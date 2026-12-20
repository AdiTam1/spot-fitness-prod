/**
 * Super-admin review of catalog values ("SPOT verified").
 *
 * Inputs to review:
 *  - fix suggestions: a trainee/coach saved a "fix values" copy of a catalog product (CustomFoodItem.fixedFrom);
 *  - source changes: a scraper sent new values for a row the admin had locked (written by the DB trigger).
 * Admin actions (all logged, all undoable): replace the values of a catalog row (locks it), publish a new
 * verified product, dismiss a suggestion, keep / take a source change.
 * The trainee's own product is never changed by any of these.
 *
 * Storage: Supabase tables/RPCs of migration 20261220_admin_verified_catalog.sql. Without Supabase (local mode and
 * the route tests) an in-memory backend mirrors the same rules.
 */
import { supabase } from '@/lib/supabase';
import { getFoodCatalogItemByIdSql } from '@/lib/supabase';
import { normalizeFoodKey } from '@/lib/scrapers/helpers';
import { barcodesEqual } from '@/lib/barcode';
import { shareIntegrityProblems } from '@/lib/customFoodShare';
import {
  getBuiltInCatalogItem,
  invalidateVerifiedIndex,
  isBuiltInCatalogId,
  setLocalVerifiedValues,
} from '@/lib/catalogVerifiedIndex';
import type {
  CustomFoodFixSource,
  CustomFoodItem,
  FoodCatalogItem,
  FoodUnit,
  MacroTargets,
} from '@/types/nutrition';

// ---------------------------------------------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------------------------------------------

export type SuggestionStatus = 'pending' | 'applied' | 'published' | 'dismissed';

export interface FixSuggestionPayload {
  name: string;
  brand?: string;
  barcode?: string;
  category?: string;
  per100g: MacroTargets;
  units?: FoodUnit[];
  /** The photo stays on the owner's product; it is read from there only when the admin opens the item. */
  hasImage: boolean;
  ownerId: string;
  ownerKind: 'trainee' | 'coach';
  ownerName?: string;
  /** The catalog row the owner corrected. Absent when the admin opened a plain personal product for sharing. */
  fixedFrom?: CustomFoodFixSource;
}

export interface FixSuggestion {
  id: string;
  ownerId: string;
  catalogId: string;
  status: SuggestionStatus;
  payload: FixSuggestionPayload;
  createdAt: string;
  updatedAt: string;
  notifiedAt?: string | null;
  resolvedAt?: string | null;
  resolvedBy?: string | null;
  resolution?: Record<string, unknown> | null;
}

export interface SourceChange {
  catalogId: string;
  name?: string;
  brand?: string;
  sourceSiteName?: string;
  status: 'pending' | 'kept_admin' | 'took_source' | 'auto_resolved';
  adminValues: MacroTargets;
  sourceBefore?: MacroTargets | null;
  sourceIncoming: MacroTargets;
  firstDetectedAt: string;
  detectedAt: string;
}

export type AdminLogAction = 'lock' | 'publish' | 'keep_admin' | 'take_source' | 'auto_release' | 'undo';

export interface AdminLogEntry {
  id: number;
  catalogId: string;
  name?: string;
  action: AdminLogAction;
  beforeValues?: MacroTargets | null;
  afterValues?: MacroTargets | null;
  suggestionId?: string | null;
  actorName?: string | null;
  note?: string | null;
  createdAt: string;
  undoneAt?: string | null;
  /** The row overrides one of the built-in products (a "publish" there means its values were replaced). */
  builtIn?: boolean;
}

export interface ReviewCounts {
  suggestions: number;
  sourceChanges: number;
  total: number;
}

export interface Actor {
  id: string;
  name: string;
}

export type RpcResult = { ok: true; logId?: number; id?: string } | { ok: false; reason: string };

// ---------------------------------------------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------------------------------------------

/** Same tolerance as the DB (catalog_macros_close): 1 kcal, 0.1 g. */
export function macrosClose(a: MacroTargets | null | undefined, b: MacroTargets | null | undefined): boolean {
  if (!a || !b) return false;
  return (
    Math.abs(a.calories - b.calories) <= 1 &&
    Math.abs(a.protein - b.protein) <= 0.1 &&
    Math.abs(a.carbs - b.carbs) <= 0.1 &&
    Math.abs(a.fat - b.fat) <= 0.1
  );
}

function toMacros(v: unknown): MacroTargets | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  const n = (x: unknown) => {
    const num = typeof x === 'number' ? x : Number(x);
    return Number.isFinite(num) ? num : 0;
  };
  return { calories: n(o.calories), protein: n(o.protein), carbs: n(o.carbs), fat: n(o.fat) };
}

/** Units for a replaced row: the row's own, plus the fix's units that it does not have yet (max 8). */
export function mergeUnits(target: FoodUnit[] | undefined, fix: FoodUnit[] | undefined): FoodUnit[] {
  const out: FoodUnit[] = [...(target || [])];
  for (const u of fix || []) {
    if (!u || !Number.isFinite(u.grams) || u.grams <= 0) continue;
    if (out.some((x) => Math.round(x.grams) === Math.round(u.grams) || x.label === u.label)) continue;
    out.push({ label: u.label, grams: u.grams });
  }
  return out.slice(0, 8);
}

/** The suggestion stored for a fix copy, or null when nothing was actually corrected. */
export function buildSuggestionPayload(
  food: CustomFoodItem,
  owner: { id: string; kind: 'trainee' | 'coach'; name?: string },
  opts: { force?: boolean } = {}
): FixSuggestionPayload | null {
  const from = food.fixedFrom?.catalogId ? food.fixedFrom : undefined;
  if (!from && !opts.force) return null;
  const extraUnits = (food.units || []).filter((u) => Math.round(u.grams) !== 100);
  // Saved without changing the values or adding a serving: nothing for the admin to review.
  if (!opts.force && from && macrosClose(food.per100g, from.per100g) && extraUnits.length === 0) return null;
  return {
    name: food.name,
    ...(food.brand ? { brand: food.brand } : {}),
    ...(food.barcode ? { barcode: food.barcode } : {}),
    ...(food.category ? { category: food.category } : {}),
    per100g: { ...food.per100g },
    ...(food.units?.length ? { units: food.units.slice(0, 8) } : {}),
    hasImage: Boolean(food.imageDataUrl),
    ownerId: owner.id,
    ownerKind: owner.kind,
    ...(owner.name ? { ownerName: owner.name } : {}),
    ...(from ? { fixedFrom: from } : {}),
  };
}

export function suggestionToCustomFood(s: FixSuggestion): CustomFoodItem {
  const p = s.payload;
  return {
    id: s.id,
    name: p.name,
    ...(p.brand ? { brand: p.brand } : {}),
    category: p.category || 'מוצרים אישיים',
    ...(p.barcode ? { barcode: p.barcode } : {}),
    per100g: p.per100g,
    units: p.units || [{ label: '100 גרם', grams: 100 }],
    scope: 'trainee',
    ownerId: p.ownerId,
    ownerRole: p.ownerKind === 'coach' ? 'coach' : 'trainee',
    ownerName: p.ownerName || '',
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
  } as CustomFoodItem;
}

/** Hebrew problems with the fix values (same rules as sharing to everyone). */
export function suggestionIntegrityProblems(s: FixSuggestion): string[] {
  return shareIntegrityProblems({ per100g: s.payload.per100g, name: s.payload.name, category: s.payload.category });
}

const PUSH_BACKLOG_THRESHOLD_DEFAULT = 200;

/** The backlog at which every new item gets its own push (the owner's rule: 200). */
export function getImmediatePushThreshold(): number {
  const raw = Number(process.env.CATALOG_REVIEW_PUSH_BACKLOG);
  return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : PUSH_BACKLOG_THRESHOLD_DEFAULT;
}

/** Israel-time date (YYYY-MM-DD) and hour, for the once-a-day digest. */
export function israelDateHour(now: Date): { date: string; hour: number } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jerusalem',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)?.value || '';
  return { date: `${get('year')}-${get('month')}-${get('day')}`, hour: Number(get('hour')) || 0 };
}

// ---------------------------------------------------------------------------------------------------------------
// Backends
// ---------------------------------------------------------------------------------------------------------------

interface CatalogRowState {
  item: FoodCatalogItem;
  locked: boolean;
  lockedSource: MacroTargets | null;
}

interface MemoryStore {
  suggestions: Map<string, FixSuggestion>;
  log: Array<AdminLogEntry & { beforeState: Record<string, unknown> | null }>;
  rows: Map<string, CatalogRowState>;
  sourceChanges: Map<string, SourceChange & { notifiedAt?: string | null }>;
  digestDate: string | null;
  nextLogId: number;
}

declare global {
  // eslint-disable-next-line no-var
  var __spotCatalogReviewMem: MemoryStore | undefined;
}

function mem(): MemoryStore {
  if (!globalThis.__spotCatalogReviewMem) {
    globalThis.__spotCatalogReviewMem = {
      suggestions: new Map(),
      log: [],
      rows: new Map(),
      sourceChanges: new Map(),
      digestDate: null,
      nextLogId: 1,
    };
  }
  return globalThis.__spotCatalogReviewMem;
}

/** Tests / local mode: put a catalog row in the in-memory store (Supabase mode reads the real table). */
export function seedLocalCatalogRow(item: FoodCatalogItem): void {
  mem().rows.set(item.id, { item, locked: false, lockedSource: null });
}

/** Tests: a scraper sent `incoming` for a locked row (what the DB trigger records). */
export function seedLocalSourceChange(catalogId: string, incoming: MacroTargets): void {
  const row = mem().rows.get(catalogId);
  if (!row) return;
  const now = new Date().toISOString();
  mem().sourceChanges.set(catalogId, {
    catalogId,
    name: row.item.name,
    status: 'pending',
    adminValues: row.item.per100g,
    sourceBefore: row.lockedSource,
    sourceIncoming: incoming,
    firstDetectedAt: now,
    detectedAt: now,
    notifiedAt: null,
  });
}

export function resetLocalCatalogReviewForTests(): void {
  globalThis.__spotCatalogReviewMem = undefined;
}

function rowToSuggestion(r: Record<string, unknown>): FixSuggestion {
  return {
    id: String(r.id),
    ownerId: String(r.trainee_id),
    catalogId: String(r.catalog_id),
    status: r.status as SuggestionStatus,
    payload: r.payload as FixSuggestionPayload,
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
    notifiedAt: (r.notified_at as string) || null,
    resolvedAt: (r.resolved_at as string) || null,
    resolvedBy: (r.resolved_by as string) || null,
    resolution: (r.resolution as Record<string, unknown>) || null,
  };
}

function rowToLog(r: Record<string, unknown>): AdminLogEntry {
  const before = (r.before_state as Record<string, unknown> | null) || null;
  return {
    id: Number(r.id),
    catalogId: String(r.catalog_id),
    action: r.action as AdminLogAction,
    beforeValues: before ? toMacros(before.values) : null,
    afterValues: toMacros(r.after_values),
    suggestionId: (r.suggestion_id as string) || null,
    actorName: (r.actor_name as string) || null,
    note: (r.note as string) || null,
    createdAt: String(r.created_at),
    undoneAt: (r.undone_at as string) || null,
  };
}

function rpcResult(data: unknown, error: unknown): RpcResult {
  if (error || !data || typeof data !== 'object') return { ok: false, reason: 'db_error' };
  const d = data as Record<string, unknown>;
  if (d.ok === true) {
    return {
      ok: true,
      ...(d.log_id != null ? { logId: Number(d.log_id) } : {}),
      ...(typeof d.id === 'string' ? { id: d.id } : {}),
    };
  }
  return { ok: false, reason: typeof d.reason === 'string' ? d.reason : 'failed' };
}

async function namesFor(ids: string[]): Promise<Map<string, { name: string; brand?: string; site?: string }>> {
  const out = new Map<string, { name: string; brand?: string; site?: string }>();
  const unique = Array.from(new Set(ids.filter(Boolean))).slice(0, 200);
  if (unique.length === 0) return out;
  if (!supabase) {
    for (const id of unique) {
      const it = mem().rows.get(id)?.item || getBuiltInCatalogItem(id);
      if (it) out.set(id, { name: it.name, brand: it.brand, site: it.sourceSiteName });
    }
    return out;
  }
  const { data } = await supabase
    .from('food_catalog_items')
    .select('id, name, brand, source_site_name')
    .in('id', unique);
  for (const r of (data || []) as Array<Record<string, unknown>>) {
    out.set(String(r.id), {
      name: String(r.name || ''),
      brand: (r.brand as string) || undefined,
      site: (r.source_site_name as string) || undefined,
    });
  }
  for (const id of unique) {
    if (!out.has(id)) {
      const b = getBuiltInCatalogItem(id);
      if (b) out.set(id, { name: b.name, brand: b.brand, site: 'מאגר SPOT מקומי' });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Suggestions
// ---------------------------------------------------------------------------------------------------------------

/**
 * Called whenever a personal product with `fixedFrom` is created or edited. Keeps one row per product:
 * a new correction re-opens a resolved row (with new values); saving the same values again changes nothing.
 * Best effort: a failure here never fails the user's save.
 */
export async function recordFixSuggestion(
  food: CustomFoodItem,
  owner: { id: string; kind: 'trainee' | 'coach'; name?: string },
  opts: { force?: boolean } = {}
): Promise<FixSuggestion | null> {
  const payload = buildSuggestionPayload(food, owner, opts);
  if (!payload) return null;
  const nowIso = new Date().toISOString();
  try {
    const existing = await getSuggestion(food.id);
    const valuesChanged =
      !existing ||
      !macrosClose(existing.payload.per100g, payload.per100g) ||
      JSON.stringify(existing.payload.units || []) !== JSON.stringify(payload.units || []);
    const reopen = existing && existing.status !== 'pending' && (valuesChanged || opts.force);
    if (existing && existing.status !== 'pending' && !reopen) return existing;
    const next: FixSuggestion = {
      id: food.id,
      ownerId: owner.id,
      catalogId: payload.fixedFrom?.catalogId || '',
      status: 'pending',
      payload,
      createdAt: existing?.createdAt || nowIso,
      updatedAt: nowIso,
      // A new or re-opened item is a new event for the notifications; an edit of a pending one is not.
      notifiedAt: existing && !reopen ? existing.notifiedAt ?? null : null,
      resolvedAt: null,
      resolvedBy: null,
      resolution: null,
    };
    if (!supabase) {
      mem().suggestions.set(next.id, next);
      return next;
    }
    const { error } = await supabase.from('catalog_fix_suggestions').upsert(
      {
        id: next.id,
        trainee_id: next.ownerId,
        catalog_id: next.catalogId,
        status: next.status,
        payload: next.payload,
        created_at: next.createdAt,
        updated_at: next.updatedAt,
        notified_at: next.notifiedAt,
        resolved_at: null,
        resolved_by: null,
        resolution: null,
      },
      { onConflict: 'id' }
    );
    return error ? null : next;
  } catch {
    // best effort
    return null;
  }
}

/** The owner deleted their product: a pending suggestion for it is closed (nothing left to review). */
export async function closeSuggestionForDeletedFood(foodId: string): Promise<void> {
  try {
    const s = await getSuggestion(foodId);
    if (!s || s.status !== 'pending') return;
    await updateSuggestion(foodId, {
      status: 'dismissed',
      resolvedAt: new Date().toISOString(),
      resolvedBy: 'owner',
      resolution: { reason: 'deleted_by_owner' },
    });
  } catch {
    // best effort
  }
}

export async function getSuggestion(id: string): Promise<FixSuggestion | null> {
  if (!supabase) return mem().suggestions.get(id) || null;
  const { data, error } = await supabase.from('catalog_fix_suggestions').select('*').eq('id', id).maybeSingle();
  if (error || !data) return null;
  return rowToSuggestion(data as Record<string, unknown>);
}

async function updateSuggestion(
  id: string,
  patch: Partial<Pick<FixSuggestion, 'status' | 'resolvedAt' | 'resolvedBy' | 'resolution' | 'notifiedAt'>>
): Promise<void> {
  if (!supabase) {
    const s = mem().suggestions.get(id);
    if (s) mem().suggestions.set(id, { ...s, ...patch, updatedAt: new Date().toISOString() });
    return;
  }
  const row: Record<string, unknown> = { updated_at: new Date().toISOString() };
  if (patch.status !== undefined) row.status = patch.status;
  if (patch.resolvedAt !== undefined) row.resolved_at = patch.resolvedAt;
  if (patch.resolvedBy !== undefined) row.resolved_by = patch.resolvedBy;
  if (patch.resolution !== undefined) row.resolution = patch.resolution;
  if (patch.notifiedAt !== undefined) row.notified_at = patch.notifiedAt;
  await supabase.from('catalog_fix_suggestions').update(row).eq('id', id);
}

export async function listPendingSuggestions(limit = 100): Promise<FixSuggestion[]> {
  if (!supabase) {
    return Array.from(mem().suggestions.values())
      .filter((s) => s.status === 'pending')
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, limit);
  }
  const { data } = await supabase
    .from('catalog_fix_suggestions')
    .select('*')
    .eq('status', 'pending')
    .order('created_at', { ascending: false })
    .limit(limit);
  return ((data || []) as Array<Record<string, unknown>>).map(rowToSuggestion);
}

// ---------------------------------------------------------------------------------------------------------------
// Source changes, log, counts
// ---------------------------------------------------------------------------------------------------------------

export async function listPendingSourceChanges(limit = 100): Promise<SourceChange[]> {
  let list: SourceChange[];
  if (!supabase) {
    list = Array.from(mem().sourceChanges.values()).filter((c) => c.status === 'pending');
  } else {
    const { data } = await supabase
      .from('catalog_source_changes')
      .select('*')
      .eq('status', 'pending')
      .order('detected_at', { ascending: false })
      .limit(limit);
    list = ((data || []) as Array<Record<string, unknown>>).map((r) => ({
      catalogId: String(r.catalog_id),
      status: r.status as SourceChange['status'],
      adminValues: toMacros(r.admin_values)!,
      sourceBefore: toMacros(r.source_before),
      sourceIncoming: toMacros(r.source_incoming)!,
      firstDetectedAt: String(r.first_detected_at),
      detectedAt: String(r.detected_at),
    }));
  }
  const names = await namesFor(list.map((c) => c.catalogId));
  return list.slice(0, limit).map((c) => {
    const n = names.get(c.catalogId);
    return { ...c, ...(n ? { name: n.name, brand: n.brand, sourceSiteName: n.site } : {}) };
  });
}

export async function listAdminLog(limit = 50): Promise<AdminLogEntry[]> {
  let list: AdminLogEntry[];
  if (!supabase) {
    list = [...mem().log].reverse().slice(0, limit).map(({ beforeState: _b, ...e }) => e);
  } else {
    const { data } = await supabase
      .from('catalog_admin_log')
      .select('*')
      .order('id', { ascending: false })
      .limit(limit);
    list = ((data || []) as Array<Record<string, unknown>>).map(rowToLog);
  }
  const names = await namesFor(list.map((e) => e.catalogId));
  return list.map((e) => ({
    ...e,
    ...(names.get(e.catalogId) ? { name: names.get(e.catalogId)!.name } : {}),
    ...(isBuiltInCatalogId(e.catalogId) ? { builtIn: true } : {}),
  }));
}

async function getLogEntry(id: number): Promise<AdminLogEntry | null> {
  if (!supabase) {
    const e = mem().log.find((x) => x.id === id);
    if (!e) return null;
    const { beforeState: _b, ...rest } = e;
    return rest;
  }
  const { data } = await supabase.from('catalog_admin_log').select('*').eq('id', id).maybeSingle();
  return data ? rowToLog(data as Record<string, unknown>) : null;
}

export async function getReviewCounts(): Promise<ReviewCounts> {
  if (!supabase) {
    const suggestions = Array.from(mem().suggestions.values()).filter((s) => s.status === 'pending').length;
    const sourceChanges = Array.from(mem().sourceChanges.values()).filter((c) => c.status === 'pending').length;
    return { suggestions, sourceChanges, total: suggestions + sourceChanges };
  }
  try {
    const { data, error } = await supabase.rpc('catalog_admin_review_counts');
    if (error || !data) return { suggestions: 0, sourceChanges: 0, total: 0 };
    const d = data as Record<string, unknown>;
    const suggestions = Number(d.suggestions) || 0;
    const sourceChanges = Number(d.source_changes) || 0;
    return { suggestions, sourceChanges, total: suggestions + sourceChanges };
  } catch {
    return { suggestions: 0, sourceChanges: 0, total: 0 };
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Catalog rows
// ---------------------------------------------------------------------------------------------------------------

/** The DB row only (null for a built-in product that has no row yet). */
async function getCatalogRow(id: string): Promise<FoodCatalogItem | null> {
  if (!supabase) return mem().rows.get(id)?.item || null;
  return (await getFoodCatalogItemByIdSql(id)).item;
}

/** What the admin compares against: the DB row, else the built-in product. */
export async function resolveTargetItem(id: string): Promise<{ item: FoodCatalogItem | null; inDb: boolean }> {
  const row = await getCatalogRow(id);
  if (row) return { item: row, inDb: true };
  const builtIn = getBuiltInCatalogItem(id);
  return { item: builtIn || null, inDb: false };
}

function memLog(
  catalogId: string,
  action: AdminLogAction,
  beforeState: Record<string, unknown> | null,
  afterValues: MacroTargets | null,
  actor: Actor,
  extra: { suggestionId?: string | null; note?: string | null } = {}
): number {
  const m = mem();
  const id = m.nextLogId++;
  m.log.push({
    id,
    catalogId,
    action,
    beforeState,
    beforeValues: beforeState ? toMacros(beforeState.values) : null,
    afterValues,
    suggestionId: extra.suggestionId ?? null,
    actorName: actor.name,
    note: extra.note ?? null,
    createdAt: new Date().toISOString(),
    undoneAt: null,
  });
  return id;
}

function valuesValid(v: MacroTargets): boolean {
  const inRange =
    v.calories >= 0 && v.calories <= 950 && [v.protein, v.carbs, v.fat].every((g) => g >= 0 && g <= 100);
  const nonZero = v.calories > 0 || v.protein > 0 || v.carbs > 0 || v.fat > 0;
  return inRange && nonZero;
}

async function setRowValues(args: {
  id: string;
  values: MacroTargets;
  units?: FoodUnit[] | null;
  actor: Actor;
  note?: string;
  suggestionId?: string;
}): Promise<RpcResult> {
  if (supabase) {
    const { data, error } = await supabase.rpc('catalog_admin_set_values', {
      p_id: args.id,
      p_values: args.values,
      p_units: args.units && args.units.length ? args.units : null,
      p_actor_id: args.actor.id,
      p_actor_name: args.actor.name,
      p_note: args.note ?? null,
      p_suggestion_id: args.suggestionId ?? null,
    });
    return rpcResult(data, error);
  }
  if (!valuesValid(args.values)) return { ok: false, reason: 'invalid_values' };
  const m = mem();
  const row = m.rows.get(args.id);
  if (!row) return { ok: false, reason: 'not_found' };
  const before = {
    exists: true,
    values: row.item.per100g,
    units: row.item.units,
    values_locked: row.locked,
    locked_source_values: row.lockedSource,
  };
  m.rows.set(args.id, {
    item: {
      ...row.item,
      per100g: { ...args.values },
      ...(args.units && args.units.length ? { units: args.units } : {}),
    },
    locked: true,
    lockedSource: row.locked ? row.lockedSource : row.item.per100g,
  });
  const sc = m.sourceChanges.get(args.id);
  if (sc && sc.status === 'pending') m.sourceChanges.set(args.id, { ...sc, status: 'kept_admin' });
  setLocalVerifiedValues(args.id, args.values);
  return {
    ok: true,
    logId: memLog(args.id, 'lock', before, args.values, args.actor, { suggestionId: args.suggestionId, note: args.note }),
  };
}

async function publishRow(args: {
  item: FoodCatalogItem;
  actor: Actor;
  note?: string;
  suggestionId?: string;
}): Promise<RpcResult> {
  const it = args.item;
  const nameNorm = [normalizeFoodKey(it.name), normalizeFoodKey(it.brand || '')].filter(Boolean).join(' ').slice(0, 280);
  if (supabase) {
    const { data, error } = await supabase.rpc('catalog_admin_publish', {
      p_item: {
        id: it.id,
        name: it.name,
        name_norm: nameNorm,
        brand: it.brand || '',
        category: it.category || '',
        barcode: it.barcode || null,
        calories: it.per100g.calories,
        protein: it.per100g.protein,
        carbs: it.per100g.carbs,
        fat: it.per100g.fat,
        units: it.units || null,
        source_site_id: it.sourceSiteId || null,
        source_site_name: it.sourceSiteName || null,
        source_url: it.sourceUrl || null,
      },
      p_actor_id: args.actor.id,
      p_actor_name: args.actor.name,
      p_note: args.note ?? null,
      p_suggestion_id: args.suggestionId ?? null,
    });
    return rpcResult(data, error);
  }
  if (!it.id || !it.name || !nameNorm) return { ok: false, reason: 'invalid_item' };
  if (!valuesValid(it.per100g)) return { ok: false, reason: 'invalid_values' };
  const m = mem();
  if (m.rows.has(it.id)) return { ok: false, reason: 'exists' };
  m.rows.set(it.id, {
    item: {
      ...it,
      source: 'scraper',
      sourceSiteId: it.sourceSiteId || 'spot_verified',
      sourceSiteName: it.sourceSiteName || 'מאומת ע״י SPOT',
    },
    locked: true,
    lockedSource: null,
  });
  setLocalVerifiedValues(it.id, it.per100g);
  return {
    ok: true,
    id: it.id,
    logId: memLog(it.id, 'publish', { exists: false }, it.per100g, args.actor, {
      suggestionId: args.suggestionId,
      note: args.note,
    }),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Admin actions
// ---------------------------------------------------------------------------------------------------------------

export type ApplyMode = 'replace' | 'publish';

export interface ApplyResult {
  ok: boolean;
  reason?: string;
  message?: string;
  catalogId?: string;
  logId?: number;
  imagePublished?: boolean;
  imageError?: string;
}

const REASON_HE: Record<string, string> = {
  invalid_values: 'הערכים בלתי אפשריים ל-100 גרם (או שכולם 0)',
  not_found: 'שורת המאגר לא נמצאה',
  exists: 'כבר קיים מוצר עם המזהה הזה',
  invalid_item: 'חסר שם למוצר',
  not_pending: 'הפריט כבר טופל',
  newer_action: 'יש פעולה חדשה יותר על אותו מוצר — בטל אותה קודם',
  already_undone: 'הפעולה כבר בוטלה',
  not_undoable: 'לא ניתן לבטל פעולה זו',
  invalid_choice: 'בחירה לא תקינה',
  target_missing: 'המוצר המקורי כבר לא קיים במאגר. אפשר לפרסם כמוצר חדש',
  ai_not_found: 'מוצר ה-AI לא נמצא',
  db_error: 'שגיאת מסד נתונים (האם מיגרציה 20261220 הורצה?)',
  integrity: 'הערכים לא עוברים את בדיקות התקינות',
};

export function reasonMessage(reason: string): string {
  return REASON_HE[reason] || 'הפעולה נכשלה';
}

function fail(reason: string, message?: string): ApplyResult {
  return { ok: false, reason, message: message || reasonMessage(reason) };
}

function newVerifiedId(): string {
  const rnd = Array.from(crypto.getRandomValues(new Uint8Array(8)))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  return `spotv-${rnd}`;
}

/**
 * Apply a fix suggestion.
 *  - replace: the values of `targetId` (default: the row the trainee corrected; or a duplicate the admin chose)
 *    become `valuesFrom` = the fix values or the target's own values (= "the catalog was right, confirm it").
 *  - publish: a new SPOT-verified product with the fix values.
 * The image is published only with includeImage (the caller passes the photo bytes it read from the owner).
 */
export async function applySuggestion(args: {
  suggestionId: string;
  mode: ApplyMode;
  targetId?: string;
  valuesFrom?: 'fix' | 'target';
  image?: Buffer | null;
  actor: Actor;
  note?: string;
  publishImage?: (catalogId: string, buf: Buffer) => Promise<{ ok: true } | { ok: false; error: string }>;
  aiApply?: (aiId: string, values: MacroTargets) => Promise<boolean>;
}): Promise<ApplyResult> {
  const s = await getSuggestion(args.suggestionId);
  if (!s) return fail('not_found', 'ההצעה לא נמצאה');
  if (s.status !== 'pending') return fail('not_pending');
  const fixValues = s.payload.per100g;

  let catalogId: string;
  let logId: number | undefined;

  if (args.mode === 'replace') {
    const targetId = (args.targetId || s.catalogId || '').trim();
    if (!targetId) return fail('target_missing', 'בחר מוצר מהמאגר להחלפת הערכים');
    const { item: target, inDb } = await resolveTargetItem(targetId);
    const valuesFrom = args.valuesFrom === 'target' ? 'target' : 'fix';
    if (!target && !targetId.startsWith('ai-')) return fail('target_missing');
    const values = valuesFrom === 'target' && target ? target.per100g : fixValues;
    if (valuesFrom === 'fix' && suggestionIntegrityProblems(s).length > 0) return fail('integrity');
    const units = valuesFrom === 'fix' ? mergeUnits(target?.units, s.payload.units) : null;

    if (targetId.startsWith('ai-')) {
      // AI products live in ai_barcode_products: fix the AI row too (it is what AI lookups return), then lock
      // its catalog copy.
      const okAi = args.aiApply ? await args.aiApply(targetId, values) : false;
      if (!okAi) return fail('ai_not_found');
    }

    if (inDb || (await getCatalogRow(targetId))) {
      const res = await setRowValues({ id: targetId, values, units, actor: args.actor, note: args.note, suggestionId: s.id });
      if (!res.ok) return fail(res.reason);
      logId = res.logId;
    } else if (target) {
      // A built-in product (code, no DB row yet): a verified row with the same id overrides it on the server.
      const res = await publishRow({
        item: { ...target, per100g: values, ...(units ? { units } : {}) },
        actor: args.actor,
        note: args.note || 'תיקון מוצר מובנה',
        suggestionId: s.id,
      });
      if (!res.ok) return fail(res.reason);
      logId = res.logId;
    } else {
      return fail('target_missing');
    }
    catalogId = targetId;
  } else {
    if (suggestionIntegrityProblems(s).length > 0) return fail('integrity');
    const id = newVerifiedId();
    const res = await publishRow({
      item: {
        id,
        name: s.payload.name,
        ...(s.payload.brand ? { brand: s.payload.brand } : {}),
        category: s.payload.category && s.payload.category !== 'מוצרים אישיים' ? s.payload.category : 'מאומת ע״י SPOT',
        ...(s.payload.barcode ? { barcode: s.payload.barcode } : {}),
        per100g: fixValues,
        units: s.payload.units?.length ? s.payload.units : [{ label: '100 גרם', grams: 100 }],
        source: 'scraper',
      },
      actor: args.actor,
      note: args.note,
      suggestionId: s.id,
    });
    if (!res.ok) return fail(res.reason);
    catalogId = id;
    logId = res.logId;
  }

  let imagePublished = false;
  let imageError: string | undefined;
  if (args.image && args.publishImage) {
    const r = await args.publishImage(catalogId, args.image).catch((e: unknown) => ({
      ok: false as const,
      error: e instanceof Error ? e.message : 'image failed',
    }));
    imagePublished = r.ok;
    if (!r.ok) imageError = r.error;
  }

  await updateSuggestion(s.id, {
    status: args.mode === 'replace' ? 'applied' : 'published',
    resolvedAt: new Date().toISOString(),
    resolvedBy: args.actor.id,
    resolution: {
      mode: args.mode,
      catalogId,
      logId: logId ?? null,
      valuesFrom: args.mode === 'replace' ? args.valuesFrom || 'fix' : 'fix',
      imagePublished,
    },
  });
  invalidateVerifiedIndex();
  return { ok: true, catalogId, logId, imagePublished, ...(imageError ? { imageError } : {}) };
}

export async function dismissSuggestion(id: string, actor: Actor, note?: string): Promise<ApplyResult> {
  const s = await getSuggestion(id);
  if (!s) return fail('not_found', 'ההצעה לא נמצאה');
  if (s.status !== 'pending') return fail('not_pending');
  await updateSuggestion(id, {
    status: 'dismissed',
    resolvedAt: new Date().toISOString(),
    resolvedBy: actor.id,
    resolution: { reason: 'dismissed', ...(note ? { note: note.slice(0, 300) } : {}) },
  });
  return { ok: true };
}

export async function resolveSourceChange(
  catalogId: string,
  choice: 'keep_admin' | 'take_source',
  actor: Actor
): Promise<ApplyResult> {
  if (supabase) {
    const { data, error } = await supabase.rpc('catalog_admin_resolve_source_change', {
      p_id: catalogId,
      p_choice: choice,
      p_actor_id: actor.id,
      p_actor_name: actor.name,
    });
    const r = rpcResult(data, error);
    if (!r.ok) return fail(r.reason);
    invalidateVerifiedIndex();
    return { ok: true, catalogId };
  }
  const m = mem();
  const c = m.sourceChanges.get(catalogId);
  if (!c || c.status !== 'pending') return fail('not_pending');
  const row = m.rows.get(catalogId);
  if (!row) return fail('not_found');
  const before = {
    exists: true,
    values: row.item.per100g,
    units: row.item.units,
    values_locked: row.locked,
    locked_source_values: row.lockedSource,
  };
  if (choice === 'keep_admin') {
    m.rows.set(catalogId, { ...row, lockedSource: c.sourceIncoming });
    m.sourceChanges.set(catalogId, { ...c, status: 'kept_admin' });
    memLog(catalogId, 'keep_admin', before, c.adminValues, actor);
  } else {
    if (!valuesValid(c.sourceIncoming)) return fail('invalid_values');
    m.rows.set(catalogId, { item: { ...row.item, per100g: c.sourceIncoming }, locked: false, lockedSource: null });
    m.sourceChanges.set(catalogId, { ...c, status: 'took_source' });
    setLocalVerifiedValues(catalogId, null);
    memLog(catalogId, 'take_source', before, c.sourceIncoming, actor);
  }
  return { ok: true, catalogId };
}

/** Undo one admin action. Undoing a suggestion's action puts the suggestion back in the queue. */
export async function undoAdminAction(logId: number, actor: Actor): Promise<ApplyResult> {
  const entry = await getLogEntry(logId);
  if (!entry) return fail('not_found', 'הפעולה לא נמצאה');
  if (supabase) {
    const { data, error } = await supabase.rpc('catalog_admin_undo', {
      p_log_id: logId,
      p_actor_id: actor.id,
      p_actor_name: actor.name,
    });
    const r = rpcResult(data, error);
    if (!r.ok) return fail(r.reason);
  } else {
    const m = mem();
    const l = m.log.find((x) => x.id === logId)!;
    if (l.undoneAt) return fail('already_undone');
    if (!['lock', 'publish', 'keep_admin', 'take_source'].includes(l.action)) return fail('not_undoable');
    const newer = m.log.find((x) => x.catalogId === l.catalogId && x.id > l.id && !x.undoneAt && x.action !== 'undo');
    if (newer) return fail('newer_action');
    if (l.action === 'publish') {
      m.rows.delete(l.catalogId);
      setLocalVerifiedValues(l.catalogId, null);
    } else {
      const row = m.rows.get(l.catalogId);
      const b = l.beforeState || {};
      const wasLocked = b.values_locked === true;
      if (row) {
        const vals = toMacros(b.values) || row.item.per100g;
        m.rows.set(l.catalogId, {
          item: { ...row.item, per100g: vals, ...(Array.isArray(b.units) ? { units: b.units as FoodUnit[] } : {}) },
          locked: wasLocked,
          lockedSource: wasLocked ? toMacros(b.locked_source_values) : null,
        });
        setLocalVerifiedValues(l.catalogId, wasLocked ? vals : null);
      }
      if (l.action === 'keep_admin' || l.action === 'take_source') {
        const c = m.sourceChanges.get(l.catalogId);
        if (c) m.sourceChanges.set(l.catalogId, { ...c, status: 'pending' });
      }
    }
    l.undoneAt = new Date().toISOString();
    memLog(l.catalogId, 'undo', null, toMacros((l.beforeState || {}).values), actor, { note: `ביטול פעולה #${l.id}` });
  }
  if (entry.suggestionId) {
    const s = await getSuggestion(entry.suggestionId);
    if (s && (s.status === 'applied' || s.status === 'published')) {
      await updateSuggestion(s.id, { status: 'pending', resolvedAt: null, resolvedBy: null, resolution: null });
    }
  }
  invalidateVerifiedIndex();
  return { ok: true, catalogId: entry.catalogId };
}

// ---------------------------------------------------------------------------------------------------------------
// Duplicates
// ---------------------------------------------------------------------------------------------------------------

export interface DuplicateCandidate {
  item: FoodCatalogItem;
  why: Array<'barcode' | 'name' | 'values'>;
}

const normName = (s: string | undefined) =>
  String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9א-ת%\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

function nameOverlap(a: string, b: string): number {
  const ta = new Set(normName(a).split(' ').filter((t) => t.length >= 2));
  const tb = new Set(normName(b).split(' ').filter((t) => t.length >= 2));
  if (ta.size === 0 || tb.size === 0) return 0;
  let common = 0;
  ta.forEach((t) => {
    if (tb.has(t)) common += 1;
  });
  return common / Math.min(ta.size, tb.size);
}

/**
 * Products that may be the same as the suggestion (to merge into one instead of adding a copy): same barcode,
 * a similar name, and close calories. `pool` = barcode matches + a name search, from the caller.
 */
export function rankDuplicateCandidates(
  s: Pick<FixSuggestionPayload, 'name' | 'barcode' | 'per100g'>,
  pool: FoodCatalogItem[],
  excludeId?: string,
  max = 8
): DuplicateCandidate[] {
  const seen = new Set<string>();
  const out: Array<DuplicateCandidate & { score: number }> = [];
  for (const item of pool) {
    if (!item?.id || item.id === excludeId || seen.has(item.id)) continue;
    if (item.source === 'custom') continue;
    seen.add(item.id);
    const why: DuplicateCandidate['why'] = [];
    let score = 0;
    if (s.barcode && item.barcode && barcodesEqual(s.barcode, item.barcode)) {
      why.push('barcode');
      score += 100;
    }
    const overlap = nameOverlap(s.name, item.name);
    if (overlap >= 0.6) {
      why.push('name');
      score += 40 * overlap;
    }
    const cal = item.per100g?.calories ?? -1;
    if (cal >= 0 && Math.abs(cal - s.per100g.calories) <= Math.max(10, 0.1 * s.per100g.calories)) {
      why.push('values');
      score += 10;
    }
    if (!why.includes('barcode') && !why.includes('name')) continue;
    out.push({ item, why, score });
  }
  return out
    .sort((a, b) => b.score - a.score)
    .slice(0, max)
    .map(({ score: _s, ...rest }) => rest);
}

// ---------------------------------------------------------------------------------------------------------------
// Notifications
// ---------------------------------------------------------------------------------------------------------------

export interface PendingNotice {
  kind: 'suggestion' | 'source';
  id: string;
  title: string;
}

/** Items no push or digest has covered yet, oldest first. */
async function listUnnotified(limit: number): Promise<PendingNotice[]> {
  if (!supabase) {
    const sugg = Array.from(mem().suggestions.values())
      .filter((s) => s.status === 'pending' && !s.notifiedAt)
      .map((s) => ({ kind: 'suggestion' as const, id: s.id, title: s.payload.name, at: s.createdAt }));
    const src = Array.from(mem().sourceChanges.values())
      .filter((c) => c.status === 'pending' && !c.notifiedAt)
      .map((c) => ({ kind: 'source' as const, id: c.catalogId, title: c.name || c.catalogId, at: c.detectedAt }));
    return [...sugg, ...src]
      .sort((a, b) => a.at.localeCompare(b.at))
      .slice(0, limit)
      .map(({ at: _a, ...n }) => n);
  }
  const [sugg, src] = await Promise.all([
    supabase
      .from('catalog_fix_suggestions')
      .select('id, payload, created_at')
      .eq('status', 'pending')
      .is('notified_at', null)
      .order('created_at', { ascending: true })
      .limit(limit),
    supabase
      .from('catalog_source_changes')
      .select('catalog_id, detected_at')
      .eq('status', 'pending')
      .is('notified_at', null)
      .order('detected_at', { ascending: true })
      .limit(limit),
  ]);
  const srcRows = (src.data || []) as Array<Record<string, unknown>>;
  const names = await namesFor(srcRows.map((r) => String(r.catalog_id)));
  const items = [
    ...((sugg.data || []) as Array<Record<string, unknown>>).map((r) => ({
      kind: 'suggestion' as const,
      id: String(r.id),
      title: String((r.payload as FixSuggestionPayload | null)?.name || ''),
      at: String(r.created_at),
    })),
    ...srcRows.map((r) => ({
      kind: 'source' as const,
      id: String(r.catalog_id),
      title: names.get(String(r.catalog_id))?.name || String(r.catalog_id),
      at: String(r.detected_at),
    })),
  ];
  return items
    .sort((a, b) => a.at.localeCompare(b.at))
    .slice(0, limit)
    .map(({ at: _a, ...n }) => n);
}

/** Atomically claim items for notification: returns only those this caller marked (overlapping runs skip them). */
async function claimNotified(kind: 'suggestion' | 'source', ids: string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  const nowIso = new Date().toISOString();
  if (!supabase) {
    const out: string[] = [];
    for (const id of ids) {
      if (kind === 'suggestion') {
        const s = mem().suggestions.get(id);
        if (s && !s.notifiedAt) {
          mem().suggestions.set(id, { ...s, notifiedAt: nowIso });
          out.push(id);
        }
      } else {
        const c = mem().sourceChanges.get(id);
        if (c && !c.notifiedAt) {
          mem().sourceChanges.set(id, { ...c, notifiedAt: nowIso });
          out.push(id);
        }
      }
    }
    return out;
  }
  const table = kind === 'suggestion' ? 'catalog_fix_suggestions' : 'catalog_source_changes';
  const key = kind === 'suggestion' ? 'id' : 'catalog_id';
  const { data } = await supabase
    .from(table)
    .update({ notified_at: nowIso })
    .in(key, ids)
    .is('notified_at', null)
    .select(key);
  return ((data || []) as Array<Record<string, unknown>>).map((r) => String(r[key]));
}

async function claimDigest(date: string): Promise<boolean> {
  if (!supabase) {
    if (mem().digestDate === date) return false;
    mem().digestDate = date;
    return true;
  }
  const { data, error } = await supabase.rpc('catalog_review_claim_digest', { p_date: date });
  return !error && data === true;
}

export interface ReviewPushMessage {
  title: string;
  body: string;
}

export const MAX_IMMEDIATE_PUSHES_PER_RUN = 10;
export const DIGEST_HOUR_ISRAEL = 9;

/**
 * Called once a minute by /api/cron/coach-alerts.
 *  - Backlog >= threshold (200): one push per new item (at most 10 a run; the rest go out in the next runs).
 *  - Below it: new items are only marked; they are counted in the daily digest (once a day, from 09:00 Israel
 *    time, when anything is pending) and in the badge on the admin dashboard.
 */
export async function runCatalogReviewNotifications(opts: {
  now?: Date;
  send: (msg: ReviewPushMessage) => Promise<void>;
}): Promise<{ immediate: number; digest: boolean; backlog: number }> {
  const now = opts.now || new Date();
  const counts = await getReviewCounts();
  const threshold = getImmediatePushThreshold();
  let immediate = 0;

  const unnotified = counts.total > 0 ? await listUnnotified(counts.total >= threshold ? MAX_IMMEDIATE_PUSHES_PER_RUN : 200) : [];
  if (counts.total >= threshold) {
    for (const n of unnotified) {
      const claimed = await claimNotified(n.kind, [n.id]);
      if (claimed.length === 0) continue;
      await opts
        .send({
          title: n.kind === 'suggestion' ? '🛠️ תיקון ערכים חדש לבדיקה' : '🔄 מקור עדכן ערכים של מוצר שתיקנת',
          body: `${n.title.slice(0, 60)} · ${counts.total} פריטים ממתינים לאישור`,
        })
        .catch(() => undefined);
      immediate += 1;
    }
  } else if (unnotified.length > 0) {
    await claimNotified('suggestion', unnotified.filter((n) => n.kind === 'suggestion').map((n) => n.id));
    await claimNotified('source', unnotified.filter((n) => n.kind === 'source').map((n) => n.id));
  }

  let digest = false;
  const { date, hour } = israelDateHour(now);
  if (counts.total > 0 && hour >= DIGEST_HOUR_ISRAEL && (await claimDigest(date))) {
    const parts: string[] = [];
    if (counts.suggestions > 0) parts.push(`${counts.suggestions} תיקוני ערכים של מתאמנים`);
    if (counts.sourceChanges > 0) parts.push(`${counts.sourceChanges} מוצרים שהמקור שלהם השתנה מאז שתיקנת`);
    await opts
      .send({ title: '📋 ממתין לאישורך במאגר המזון', body: parts.join(' · ') })
      .catch(() => undefined);
    digest = true;
  }
  return { immediate, digest, backlog: counts.total };
}

// ---------------------------------------------------------------------------------------------------------------
// Legacy global products (meta) -> verified catalog rows
// ---------------------------------------------------------------------------------------------------------------

/** A legacy "global" product as a catalog row with the same id (so diary references keep working). */
export function globalCustomFoodToCatalogItem(food: CustomFoodItem): FoodCatalogItem {
  return {
    id: food.id,
    name: food.name,
    ...(food.brand ? { brand: food.brand } : {}),
    category: food.category && food.category !== 'מוצרים אישיים' ? food.category : 'מאומת ע״י SPOT',
    ...(food.barcode ? { barcode: food.barcode } : {}),
    per100g: food.per100g,
    units: food.units?.length ? food.units : [{ label: '100 גרם', grams: 100 }],
    source: 'scraper',
  };
}

/**
 * Publish legacy global products as verified rows. Returns the ids that are now in the catalog (published now,
 * or already there), which the caller removes from the meta list; failures stay in meta.
 */
export async function migrateGlobalFoodsToCatalog(
  foods: CustomFoodItem[],
  actor: Actor
): Promise<{ moved: string[]; failed: Array<{ id: string; name: string; reason: string }> }> {
  const moved: string[] = [];
  const failed: Array<{ id: string; name: string; reason: string }> = [];
  for (const food of foods) {
    const res = await publishRow({
      item: globalCustomFoodToCatalogItem(food),
      actor,
      note: 'הועבר ממוצרי המערכת הגלובליים',
    });
    if (res.ok || res.reason === 'exists') moved.push(food.id);
    else failed.push({ id: food.id, name: food.name, reason: reasonMessage(res.reason) });
  }
  invalidateVerifiedIndex();
  return { moved, failed };
}

export { isBuiltInCatalogId };
