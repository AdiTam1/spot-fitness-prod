import { runInBackground } from './backgroundWork';
import { waitUntil } from '@vercel/functions';
import { canonicalBarcode, isGtinLength, isValidGtinChecksum } from '@/lib/barcode';
import { decodeHtmlEntities } from '@/lib/scrapers/helpers';
import type { FoodCatalogItem } from '@/types/nutrition';

/**
 * barcode_identities: a barcode + product name even when we have NO nutrition values for it.
 * Fed by scrapers (skipped items), the Open Food Facts dump and live lookups; read by the
 * barcode search (name-based "similar" without values) and by the web-grounded AI lookup
 * (which searches far better with a known name than with a bare number).
 *
 * Writes are queued in memory and flushed in batches through ONE RPC (DB egress only, never Vercel FOT).
 * Nothing here ever throws into the caller.
 */

export interface BarcodeIdentity {
  barcode: string;
  name: string;
  brand?: string | null;
  sizeText?: string | null;
  imageUrl?: string | null;
  sourceUrl?: string | null;
  sources?: string[];
}

export interface BarcodeIdentityInput {
  barcode: string;
  name: string;
  brand?: string | null;
  sizeText?: string | null;
  imageUrl?: string | null;
  sourceUrl?: string | null;
  source: string;
}

const FLUSH_AT = 200;
const RPC_BATCH = 500;
const MEMORY_CAP = 5000;
const FLUSH_DELAY_MS = 2000;

const PLACEHOLDER_RE = /^ברקוד\s*[0-9]+$/;

let queue = new Map<string, BarcodeIdentityInput>();
let timer: ReturnType<typeof setTimeout> | null = null;
let writesEnabled = true;
let tableMissing = false;
const memory = new Map<string, BarcodeIdentity>();

function clip(value: string | null | undefined, max: number): string | null {
  // Sources (OFF dump, retailer HTML) leave entities such as &quot; in names.
  const v = decodeHtmlEntities(String(value ?? '')).replace(/\s+/g, ' ').trim();
  return v ? v.slice(0, max) : null;
}

/** Validates + normalizes one candidate. Returns null when it is not worth storing. */
export function normalizeIdentityInput(raw: BarcodeIdentityInput): BarcodeIdentityInput | null {
  const digits = String(raw.barcode || '').replace(/\D/g, '');
  if (!isGtinLength(digits) || !isValidGtinChecksum(digits)) return null;
  const barcode = canonicalBarcode(digits);
  if (!/^[0-9]{13,14}$/.test(barcode)) return null;
  const name = clip(raw.name, 200);
  if (!name || name.length < 3) return null;
  if (/^[0-9\s.\-]+$/.test(name) || PLACEHOLDER_RE.test(name)) return null;
  return {
    barcode,
    name,
    brand: clip(raw.brand, 120),
    sizeText: clip(raw.sizeText, 60),
    imageUrl: /^https?:\/\//i.test(String(raw.imageUrl || '')) ? clip(raw.imageUrl, 500) : null,
    sourceUrl: /^https?:\/\//i.test(String(raw.sourceUrl || '')) ? clip(raw.sourceUrl, 500) : null,
    source: clip(raw.source, 40) || 'unknown',
  };
}

export function setBarcodeIdentityWritesEnabled(enabled: boolean): void {
  writesEnabled = enabled;
  if (!enabled) clearBarcodeIdentityQueue();
}

export function clearBarcodeIdentityQueue(): void {
  queue = new Map();
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
}

export function pendingBarcodeIdentityCount(): number {
  return queue.size;
}

export function resetBarcodeIdentitiesForTests(): void {
  clearBarcodeIdentityQueue();
  memory.clear();
  writesEnabled = true;
  tableMissing = false;
}

/** Queue one identity for a batched write. Cheap and synchronous; invalid input is ignored. */
export function queueBarcodeIdentity(raw: BarcodeIdentityInput): void {
  if (!writesEnabled) return;
  const item = normalizeIdentityInput(raw);
  if (!item) return;
  const existing = queue.get(item.barcode);
  // Keep the longer (usually more descriptive) name within one batch.
  if (!existing || item.name.length > existing.name.length) queue.set(item.barcode, item);
  if (queue.size >= FLUSH_AT) {
    runInBackground(flushBarcodeIdentities());
    return;
  }
  if (!timer) {
    timer = setTimeout(() => {
      timer = null;
      const task = flushBarcodeIdentities();
      try {
        waitUntil(task);
      } catch {
        void task;
      }
    }, FLUSH_DELAY_MS);
    (timer as { unref?: () => void }).unref?.();
  }
}

function rememberInMemory(items: BarcodeIdentityInput[]): void {
  for (const it of items) {
    const prev = memory.get(it.barcode);
    if (prev) {
      prev.brand = prev.brand || it.brand;
      prev.sizeText = prev.sizeText || it.sizeText;
      prev.imageUrl = prev.imageUrl || it.imageUrl;
      prev.sourceUrl = prev.sourceUrl || it.sourceUrl;
      if (!prev.sources?.includes(it.source)) prev.sources = [...(prev.sources || []), it.source];
      continue;
    }
    if (memory.size >= MEMORY_CAP) {
      const oldest = memory.keys().next().value;
      if (oldest) memory.delete(oldest);
    }
    memory.set(it.barcode, {
      barcode: it.barcode,
      name: it.name,
      brand: it.brand,
      sizeText: it.sizeText,
      imageUrl: it.imageUrl,
      sourceUrl: it.sourceUrl,
      sources: [it.source],
    });
  }
}

/** Writes everything queued. Returns the number of rows the DB reports as inserted/updated. */
export async function flushBarcodeIdentities(): Promise<number> {
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
  if (!queue.size) return 0;
  const items = Array.from(queue.values());
  queue = new Map();
  if (!writesEnabled) return 0;
  try {
    const { supabase } = await import('@/lib/supabase');
    if (!supabase) {
      rememberInMemory(items);
      return items.length;
    }
    if (tableMissing) return 0;
    let affected = 0;
    for (let i = 0; i < items.length; i += RPC_BATCH) {
      const slice = items.slice(i, i + RPC_BATCH).map((it) => ({
        barcode: it.barcode,
        name: it.name,
        brand: it.brand,
        size_text: it.sizeText,
        image_url: it.imageUrl,
        source_url: it.sourceUrl,
        source: it.source,
      }));
      const { data, error } = await supabase.rpc('upsert_barcode_identities', { p_items: slice });
      if (error) {
        const msg = String(error.message || '');
        if (/does not exist|schema cache|could not find/i.test(msg)) tableMissing = true;
        break;
      }
      affected += Number(data) || 0;
    }
    return affected;
  } catch {
    return 0;
  }
}

/** Single-barcode read (canonical 13/14-digit key). Returns null when unknown or when the table is absent. */
export async function getBarcodeIdentity(code: string): Promise<BarcodeIdentity | null> {
  const digits = String(code || '').replace(/\D/g, '');
  if (!isGtinLength(digits)) return null;
  const key = canonicalBarcode(digits);
  try {
    const { supabase } = await import('@/lib/supabase');
    if (!supabase) return memory.get(key) ?? null;
    if (tableMissing) return null;
    const { data, error } = await supabase
      .from('barcode_identities')
      .select('barcode,name,brand,size_text,image_url,source_url,sources')
      .eq('barcode', key)
      .maybeSingle();
    if (error) {
      if (/does not exist|schema cache|could not find/i.test(String(error.message || ''))) tableMissing = true;
      return null;
    }
    if (!data) return null;
    const row = data as Record<string, unknown>;
    return {
      barcode: String(row.barcode),
      name: String(row.name),
      brand: (row.brand as string | null) ?? null,
      sizeText: (row.size_text as string | null) ?? null,
      imageUrl: (row.image_url as string | null) ?? null,
      sourceUrl: (row.source_url as string | null) ?? null,
      sources: Array.isArray(row.sources) ? (row.sources as string[]) : [],
    };
  } catch {
    return null;
  }
}

/** Compact shape sent to the client (one small object, only for a barcode we know by name but have no values for). */
export function identityForClient(id: BarcodeIdentity): { name: string; brand?: string; sizeText?: string; sources: string[] } {
  return {
    name: id.name,
    ...(id.brand ? { brand: id.brand } : {}),
    ...(id.sizeText ? { sizeText: id.sizeText } : {}),
    sources: (id.sources || []).slice(0, 4),
  };
}

/** Zero-macro pseudo item used ONLY as a name seed for "similar products"; never returned to the client. */
export function identitySeedItem(id: BarcodeIdentity): FoodCatalogItem {
  return {
    id: `identity-${id.barcode}`,
    name: id.name,
    ...(id.brand ? { brand: id.brand } : {}),
    category: '',
    barcode: id.barcode,
    per100g: { calories: 0, protein: 0, carbs: 0, fat: 0 },
    units: [],
  };
}
