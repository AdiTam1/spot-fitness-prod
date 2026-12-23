import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import net from 'node:net';
import sharp from 'sharp';
import { supabase } from '@/lib/supabase';
import {
  buildCatalogPublicUrl,
  deleteR2Object,
  extractCatalogKeyFromPublicUrl,
  getR2Config,
  headR2Object,
  uploadR2Object,
} from '@/lib/r2Storage';
import { BROWSER_USER_AGENT } from '@/lib/scrapers/helpers';

export const CATALOG_IMAGE_MAX_DOWNLOAD_BYTES = 5 * 1024 * 1024; // 5 MB
export const CATALOG_IMAGE_MAX_PIXELS = 25_000_000; // ~5000x5000 max (Anti-Decompression Bomb)
export const CATALOG_IMAGE_WEBP_SIZE = 240;
export const CATALOG_IMAGE_WEBP_QUALITY = 78;

let sharpConfigured = false;
function ensureSharpConfigured(): void {
  if (sharpConfigured) return;
  try {
    sharp.concurrency(1);
    sharp.cache({ items: 0, memory: 0, files: 0 });
  } catch {
    // ignore if mocked or constrained
  }
  sharpConfigured = true;
}

export function normalizeCatalogImageUrl(rawUrl?: string | null): string | null {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed || !/^https:\/\//i.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    if (parsed.port && parsed.port !== '443') return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

export function computeSourceImageHash(normalizedUrl?: string | null): string | null {
  const norm = normalizeCatalogImageUrl(normalizedUrl);
  if (!norm) return null;
  return crypto.createHash('sha256').update(norm).digest('hex').slice(0, 32);
}

export function computeCatalogItemHash12(
  catalogId: string,
  barcode?: string | null,
  sourceSiteId?: string | null
): string {
  const cleanSite = (sourceSiteId || 'catalog').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '') || 'catalog';
  const cleanCode = (barcode || '').replace(/[^0-9]/g, '');
  const seed = cleanCode ? `${cleanSite}:bc:${cleanCode}` : `${cleanSite}:id:${catalogId}`;
  return crypto.createHash('sha256').update(seed).digest('hex').slice(0, 12);
}

export function buildVersionedCatalogImageKey(opts: {
  catalogId: string;
  sourceSiteId?: string | null;
  barcode?: string | null;
  sourceImageHash: string;
}): string {
  const safeSite =
    (opts.sourceSiteId || 'catalog')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, '') || 'catalog';
  const item12 = computeCatalogItemHash12(opts.catalogId, opts.barcode, safeSite);
  const img8 = opts.sourceImageHash.slice(0, 8);
  return `catalog/${safeSite}/${item12}-${img8}.webp`;
}

function ipv4ToInt(ip: string): number | null {
  const m = ip.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return null;
  const parts = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  if (parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return (((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0);
}

export function isPrivateOrReservedIp(rawIp: string): boolean {
  const ip = String(rawIp || '').trim().toLowerCase().replace(/%.*$/, '');
  if (!ip) return true;

  const ipVer = net.isIP(ip);
  if (ipVer === 4) {
    const a = Number(ip.split('.')[0]);
    const b = Number(ip.split('.')[1]);
    if (a === 0 || a === 10 || a === 127) return true; // 0.0.0.0/8, 10/8, 127/8
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64/10
    if (a === 169 && b === 254) return true; // Link-local / Cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16/12
    if (a === 192 && b === 168) return true; // 192.168/16
    if (a === 192 && b === 0) return true;
    if (a >= 224) return true; // Multicast / Reserved
    const num = ipv4ToInt(ip);
    if (num === null) return true;
    return false;
  }

  if (ipVer === 6) {
    if (ip === '::' || ip === '::1') return true;
    if (ip.startsWith('fc') || ip.startsWith('fd')) return true; // ULA fc00::/7
    if (ip.startsWith('fe8') || ip.startsWith('fe9') || ip.startsWith('fea') || ip.startsWith('feb')) {
      return true; // Link-local fe80::/10
    }
    const v4Mapped = ip.match(/^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
    if (v4Mapped) {
      return isPrivateOrReservedIp(v4Mapped[1]);
    }
    return false;
  }

  return true;
}

export function isObviousUnsafeHostname(hostname: string): boolean {
  const h = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (
    h === 'localhost' ||
    h.endsWith('.localhost') ||
    h.endsWith('.local') ||
    h.endsWith('.internal') ||
    h.endsWith('.arpa')
  ) {
    return true;
  }
  if (net.isIP(h) !== 0) {
    return isPrivateOrReservedIp(h);
  }
  return false;
}

export async function assertSafePublicHttpsUrl(
  rawUrl: string,
  skipDnsLookup = false
): Promise<URL> {
  const normalized = normalizeCatalogImageUrl(rawUrl);
  if (!normalized) {
    throw new Error('כתובת תמונה חייבת להיות HTTPS תקנית');
  }
  const parsed = new URL(normalized);
  if (isObviousUnsafeHostname(parsed.hostname)) {
    throw new Error('כתובת תמונה פנימית או חסומה מטעמי אבטחה');
  }

  if (!skipDnsLookup) {
    const records = await dns.lookup(parsed.hostname, { all: true }).catch(() => []);
    if (!Array.isArray(records) || records.length === 0) {
      throw new Error('לא ניתן לאמת כתובת DNS של התמונה');
    }
    for (const rec of records) {
      if (isPrivateOrReservedIp(rec.address)) {
        throw new Error('היעד מתרגם לכתובת רשת פנימית (חסימת SSRF)');
      }
    }
  }

  return parsed;
}

export function detectCatalogImageMagicMime(buf: Buffer): string | null {
  if (!buf || buf.length < 12) return null;
  const headText = buf
    .subarray(0, Math.min(buf.length, 96))
    .toString('utf8')
    .trimStart()
    .toLowerCase();
  if (
    headText.startsWith('<svg') ||
    headText.startsWith('<?xml') ||
    headText.startsWith('<!doctype') ||
    headText.startsWith('<html') ||
    headText.startsWith('<head') ||
    headText.startsWith('<script')
  ) {
    return null;
  }
  // JPEG
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  // PNG
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  // WebP
  if (
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  // GIF87a / GIF89a
  const gifSig = buf.subarray(0, 6).toString('ascii');
  if (gifSig === 'GIF87a' || gifSig === 'GIF89a') return 'image/gif';
  // ISO BMFF (AVIF / HEIC / HEIF)
  if (buf[4] === 0x66 && buf[5] === 0x74 && buf[6] === 0x79 && buf[7] === 0x70) {
    const brand = buf.subarray(8, 12).toString('ascii').toLowerCase();
    if (brand === 'avif' || brand === 'avis') return 'image/avif';
    if (brand === 'mif1' || brand === 'msf1') return 'image/heif';
    if (['heic', 'heix', 'hevc', 'hevx'].includes(brand)) return 'image/heic';
  }
  return null;
}

export async function fetchAndCompressCatalogImage(
  rawImageUrl: string,
  opts: { timeoutMs?: number; maxDownloadBytes?: number } = {}
): Promise<{
  ok: boolean;
  webpBuffer?: Buffer;
  sourceContentType?: string;
  error?: string;
}> {
  const timeoutMs = opts.timeoutMs ?? 8_000;
  const maxBytes = opts.maxDownloadBytes ?? CATALOG_IMAGE_MAX_DOWNLOAD_BYTES;
  const startedAt = Date.now();
  let currentUrl = rawImageUrl;

  for (let hop = 0; hop < 4; hop++) {
    let parsed: URL;
    try {
      parsed = await assertSafePublicHttpsUrl(currentUrl);
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'כתובת תמונה אינה בטוחה',
      };
    }

    const remainingMs = Math.max(1500, timeoutMs - (Date.now() - startedAt));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), remainingMs);

    try {
      const res = await fetch(parsed.toString(), {
        method: 'GET',
        redirect: 'manual',
        cache: 'no-store',
        signal: controller.signal,
        headers: {
          'User-Agent': BROWSER_USER_AGENT,
          Accept: 'image/avif,image/webp,image/png,image/jpeg,image/*,*/*;q=0.5',
        },
      });

      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location');
        await res.body?.cancel().catch(() => {});
        if (!location || hop >= 3) {
          return { ok: false, error: 'יותר מדי הפניות בהורדת התמונה' };
        }
        currentUrl = new URL(location, parsed).toString();
        continue;
      }

      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        return { ok: false, error: `HTTP ${res.status} בהורדת תמונת מקור` };
      }

      const ct = (res.headers.get('content-type') || '').toLowerCase();
      if (ct.includes('text/html') || ct.includes('svg') || ct.includes('application/json')) {
        await res.body?.cancel().catch(() => {});
        return { ok: false, error: `סוג תוכן לא תקין מהשרת (${ct})` };
      }

      const lenHeader = res.headers.get('content-length');
      if (lenHeader !== null && /^\d+$/.test(lenHeader) && Number(lenHeader) > maxBytes) {
        await res.body?.cancel().catch(() => {});
        return { ok: false, error: 'תמונת מקור גדולה מדי (>5MB)' };
      }

      let rawBuf: Buffer;
      if (!res.body) {
        const arr = await res.arrayBuffer();
        if (arr.byteLength > maxBytes) {
          return { ok: false, error: 'תמונת מקור גדולה מדי (>5MB)' };
        }
        rawBuf = Buffer.from(arr);
      } else {
        const reader = res.body.getReader();
        const chunks: Uint8Array[] = [];
        let total = 0;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            total += value.byteLength;
            if (total > maxBytes) {
              await reader.cancel().catch(() => {});
              return { ok: false, error: 'תמונת מקור חורגת מ-5MB בזרימה' };
            }
            chunks.push(value);
          }
        }
        rawBuf = Buffer.concat(
          chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength))
        );
      }

      const magicMime = detectCatalogImageMagicMime(rawBuf);
      if (!magicMime) {
        return { ok: false, error: 'חתימת הקובץ (Magic Bytes) אינה תמונה תקנית' };
      }

      ensureSharpConfigured();
      const webpBuffer = await sharp(rawBuf, {
        limitInputPixels: CATALOG_IMAGE_MAX_PIXELS,
        failOn: 'none',
      })
        .rotate()
        .resize(CATALOG_IMAGE_WEBP_SIZE, CATALOG_IMAGE_WEBP_SIZE, {
          fit: 'inside',
          withoutEnlargement: true,
        })
        .webp({ quality: CATALOG_IMAGE_WEBP_QUALITY, effort: 4 })
        .toBuffer();

      if (webpBuffer.byteLength < 64) {
        return { ok: false, error: 'פלט התמונה המכווץ ריק' };
      }

      return {
        ok: true,
        webpBuffer,
        sourceContentType: magicMime,
      };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'שגיאה בהורדת תמונת מקור',
      };
    } finally {
      clearTimeout(timer);
    }
  }

  return { ok: false, error: 'חריגת הפניות בהורדת התמונה' };
}

export interface CatalogImageQueueRow {
  id: string;
  name?: string | null;
  barcode?: string | null;
  source_site_id?: string | null;
  source_image_url?: string | null;
  source_image_hash?: string | null;
  image_url?: string | null;
  image_status?: string | null;
  image_attempts?: number | null;
}

export interface CatalogImageFailureSample {
  id: string;
  name?: string;
  sourceSiteId?: string;
  sourceImageUrl?: string;
  error: string;
}

export async function syncSingleCatalogItemImage(
  row: CatalogImageQueueRow,
  batchBufferCache?: Map<string, Promise<{ buffer: Buffer | null; error?: string }>>
): Promise<{
  status: 'synced' | 'recovered' | 'skipped' | 'failed';
  imageUrl?: string;
  error?: string;
}> {
  const cfg = getR2Config();
  if (!cfg.catalogConfigured) {
    return { status: 'skipped', error: 'R2 Catalog אינו מוגדר' };
  }
  if (row.image_status === 'disabled') {
    return { status: 'skipped' };
  }

  const normalizedSourceUrl = normalizeCatalogImageUrl(row.source_image_url);
  const srcHash =
    row.source_image_hash ||
    (normalizedSourceUrl ? computeSourceImageHash(normalizedSourceUrl) : null);

  if (!normalizedSourceUrl || !srcHash) {
    if (supabase) {
      await supabase
        .from('food_catalog_items')
        .update({ image_status: 'none' })
        .eq('id', row.id);
    }
    return { status: 'skipped' };
  }

  const targetKey = buildVersionedCatalogImageKey({
    catalogId: row.id,
    sourceSiteId: row.source_site_id,
    barcode: row.barcode,
    sourceImageHash: srcHash,
  });
  const targetPublicUrl = buildCatalogPublicUrl(targetKey, cfg.publicCatalogBaseUrl);

  if (row.image_status === 'synced' && row.image_url === targetPublicUrl) {
    return { status: 'skipped', imageUrl: targetPublicUrl };
  }

  // Layer 3 crash-recovery guard: if exact versioned object already exists in R2, skip download & PUT
  const existingHead = await headR2Object(cfg.catalogBucket, targetKey);
  if (existingHead.ok && existingHead.exists && (existingHead.sizeBytes ?? 0) > 64) {
    if (supabase) {
      await supabase
        .from('food_catalog_items')
        .update({
          image_url: targetPublicUrl,
          source_image_hash: srcHash,
          image_status: 'synced',
          image_attempts: 0,
          image_updated_at: new Date().toISOString(),
        })
        .eq('id', row.id);
    }
    return { status: 'recovered', imageUrl: targetPublicUrl };
  }

  // Shared in-memory deduplication for identical source image URLs within the same batch
  let webpBuffer: Buffer | null = null;
  let downloadError: string | undefined;

  if (batchBufferCache) {
    let inflight = batchBufferCache.get(srcHash);
    if (!inflight) {
      inflight = fetchAndCompressCatalogImage(normalizedSourceUrl).then((res) => ({
        buffer: res.ok && res.webpBuffer ? res.webpBuffer : null,
        error: res.ok ? undefined : res.error,
      }));
      batchBufferCache.set(srcHash, inflight);
    }
    const cached = await inflight;
    webpBuffer = cached.buffer;
    downloadError = cached.error;
  } else {
    const res = await fetchAndCompressCatalogImage(normalizedSourceUrl);
    if (res.ok && res.webpBuffer) {
      webpBuffer = res.webpBuffer;
    } else {
      downloadError = res.error;
    }
  }

  if (!webpBuffer) {
    const nextAttempts = Math.max(0, Number(row.image_attempts) || 0) + 1;
    if (supabase) {
      await supabase
        .from('food_catalog_items')
        .update({
          image_attempts: nextAttempts,
          image_status: nextAttempts >= 3 ? 'failed' : 'pending',
          image_updated_at: new Date().toISOString(),
        })
        .eq('id', row.id);
    }
    return {
      status: 'failed',
      error: downloadError || 'כשל בהורדה/דחיסה של התמונה',
    };
  }

  const uploadRes = await uploadR2Object({
    bucket: cfg.catalogBucket,
    key: targetKey,
    body: webpBuffer,
    contentType: 'image/webp',
    cacheControl: 'public, max-age=31536000, immutable',
  });

  if (!uploadRes.ok) {
    return {
      status: 'failed',
      error: uploadRes.error || 'כשל בהעלאה ל-Cloudflare R2',
    };
  }

  if (supabase) {
    await supabase
      .from('food_catalog_items')
      .update({
        image_url: targetPublicUrl,
        source_image_hash: srcHash,
        image_status: 'synced',
        image_attempts: 0,
        image_updated_at: new Date().toISOString(),
      })
      .eq('id', row.id);
  }

  // Clean up previous R2 key ONLY after new image uploaded and DB updated
  const oldKey = extractCatalogKeyFromPublicUrl(row.image_url);
  if (oldKey && oldKey !== targetKey) {
    void deleteR2Object(cfg.catalogBucket, oldKey).catch(() => {});
  }

  return { status: 'synced', imageUrl: targetPublicUrl };
}

export async function syncPendingCatalogImagesBatch(opts: {
  limit?: number;
  concurrency?: number;
  sourceSiteId?: string;
  timeBudgetMs?: number;
} = {}): Promise<{
  ok: boolean;
  r2Configured: boolean;
  processed: number;
  synced: number;
  recovered: number;
  failed: number;
  skipped: number;
  remainingPending?: number;
  failedSamples?: CatalogImageFailureSample[];
  error?: string;
}> {
  const cfg = getR2Config();
  if (!cfg.catalogConfigured) {
    return {
      ok: true,
      r2Configured: false,
      processed: 0,
      synced: 0,
      recovered: 0,
      failed: 0,
      skipped: 0,
    };
  }
  if (!supabase) {
    return {
      ok: false,
      r2Configured: true,
      processed: 0,
      synced: 0,
      recovered: 0,
      failed: 0,
      skipped: 0,
      error: 'Supabase אינו מוגדר',
    };
  }

  const limit = Math.min(100, Math.max(1, opts.limit ?? 30));
  const concurrency = Math.min(3, Math.max(1, opts.concurrency ?? 2));
  const timeBudgetMs = Math.max(5_000, opts.timeBudgetMs ?? 42_000);
  const startedAt = Date.now();

  let q = supabase
    .from('food_catalog_items')
    .select(
      'id, name, barcode, source_site_id, source_image_url, source_image_hash, image_url, image_status, image_attempts'
    )
    .eq('image_status', 'pending')
    .not('source_image_url', 'is', null)
    .lt('image_attempts', 3)
    .order('pick_count', { ascending: false })
    .order('updated_at', { ascending: false })
    .limit(limit);

  if (opts.sourceSiteId) {
    q = q.eq('source_site_id', opts.sourceSiteId);
  }

  const { data: rows, error } = await q;
  if (error) {
    return {
      ok: false,
      r2Configured: true,
      processed: 0,
      synced: 0,
      recovered: 0,
      failed: 0,
      skipped: 0,
      error: error.message,
    };
  }

  const items = (rows || []) as CatalogImageQueueRow[];
  const bufferCache = new Map<string, Promise<{ buffer: Buffer | null; error?: string }>>();

  let processed = 0;
  let synced = 0;
  let recovered = 0;
  let failed = 0;
  let skipped = 0;
  let idx = 0;
  const failedSamples: CatalogImageFailureSample[] = [];

  async function worker() {
    while (true) {
      if (Date.now() - startedAt > timeBudgetMs) return;
      const curIdx = idx++;
      if (curIdx >= items.length) return;
      const item = items[curIdx];
      processed++;
      const res = await syncSingleCatalogItemImage(item, bufferCache);
      if (res.status === 'synced') synced++;
      else if (res.status === 'recovered') recovered++;
      else if (res.status === 'failed') {
        failed++;
        if (failedSamples.length < 15) {
          failedSamples.push({
            id: item.id,
            name: item.name ? String(item.name).slice(0, 180) : undefined,
            sourceSiteId: item.source_site_id || undefined,
            sourceImageUrl: item.source_image_url || undefined,
            error: res.error || 'כשל בהורדה/העלאה ל-R2',
          });
        }
      } else skipped++;
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));

  const { count: remainingPending } = await supabase
    .from('food_catalog_items')
    .select('id', { count: 'exact', head: true })
    .eq('image_status', 'pending')
    .not('source_image_url', 'is', null)
    .lt('image_attempts', 3);

  return {
    ok: true,
    r2Configured: true,
    processed,
    synced,
    recovered,
    failed,
    skipped,
    remainingPending: remainingPending ?? undefined,
    ...(failedSamples.length > 0 ? { failedSamples } : {}),
  };
}

/**
 * משמש להשלמה שקטה ברקע (`waitUntil`) בסריקת ברקוד או העשרת מוצר כשקיים `sourceImageUrl` ללא CDN.
 */
export async function lazySyncCatalogItemImage(item: {
  id: string;
  barcode?: string;
  sourceSiteId?: string;
  sourceImageUrl?: string;
  imageDataUrl?: string;
}): Promise<string | undefined> {
  const cfg = getR2Config();
  if (!cfg.catalogConfigured || !item.id || !item.sourceImageUrl) {
    return item.imageDataUrl;
  }
  if (item.imageDataUrl && extractCatalogKeyFromPublicUrl(item.imageDataUrl)) {
    return item.imageDataUrl;
  }
  const res = await syncSingleCatalogItemImage({
    id: item.id,
    barcode: item.barcode,
    source_site_id: item.sourceSiteId,
    source_image_url: item.sourceImageUrl,
    image_url: item.imageDataUrl,
    image_status: 'pending',
    image_attempts: 0,
  });
  return res.imageUrl || item.imageDataUrl;
}

/**
 * Kill Switch: מסיר ומנטרל את כל תמונות המקור מאתר מסוים ב-R2 וב-Postgres.
 */
export async function disableSourceCatalogImages(
  sourceSiteId: string
): Promise<{ ok: boolean; disabledCount: number; deletedObjects: number; error?: string }> {
  const cleanSite = String(sourceSiteId || '').trim();
  if (!supabase || !cleanSite) {
    return { ok: false, disabledCount: 0, deletedObjects: 0, error: 'פרמטרים חסרים' };
  }

  const cfg = getR2Config();
  let deletedObjects = 0;

  if (cfg.catalogConfigured) {
    const { data: rows } = await supabase
      .from('food_catalog_items')
      .select('id, image_url')
      .eq('source_site_id', cleanSite)
      .not('image_url', 'is', null)
      .limit(5000);

    const keys = (rows || [])
      .map((r) => extractCatalogKeyFromPublicUrl(String((r as { image_url?: string }).image_url || '')))
      .filter((k): k is string => Boolean(k));

    for (let i = 0; i < keys.length; i += 8) {
      const slice = keys.slice(i, i + 8);
      const res = await Promise.all(slice.map((k) => deleteR2Object(cfg.catalogBucket, k)));
      deletedObjects += res.filter((r) => r.ok).length;
    }
  }

  const { error: updErr, count } = await supabase
    .from('food_catalog_items')
    .update(
      {
        image_status: 'disabled',
        image_url: null,
        image_updated_at: new Date().toISOString(),
      },
      { count: 'exact' }
    )
    .eq('source_site_id', cleanSite);

  if (updErr) {
    return {
      ok: false,
      disabledCount: 0,
      deletedObjects,
      error: updErr.message,
    };
  }

  return {
    ok: true,
    disabledCount: count ?? 0,
    deletedObjects,
  };
}

/**
 * Admin catalog review: publish an uploaded product photo (a trainee's personal product, only when the admin
 * saw it and chose to include it) as the public catalog image of `catalogId`. The image is re-encoded to the
 * same small WebP as scraped images (strips EXIF/GPS), stored under verified/ and written to image_url.
 */
export async function publishUploadedCatalogImage(
  catalogId: string,
  rawBuf: Buffer
): Promise<{ ok: true; imageUrl: string } | { ok: false; error: string }> {
  const cfg = getR2Config();
  if (!cfg.catalogConfigured) return { ok: false, error: 'R2 Catalog אינו מוגדר' };
  if (!rawBuf || rawBuf.byteLength < 64 || rawBuf.byteLength > 5 * 1024 * 1024) {
    return { ok: false, error: 'קובץ התמונה ריק או גדול מדי' };
  }
  if (!detectCatalogImageMagicMime(rawBuf)) return { ok: false, error: 'הקובץ אינו תמונה תקנית' };
  let webp: Buffer;
  try {
    ensureSharpConfigured();
    webp = await sharp(rawBuf, { limitInputPixels: CATALOG_IMAGE_MAX_PIXELS, failOn: 'none' })
      .rotate()
      .resize(CATALOG_IMAGE_WEBP_SIZE, CATALOG_IMAGE_WEBP_SIZE, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality: CATALOG_IMAGE_WEBP_QUALITY, effort: 4 })
      .toBuffer();
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'דחיסת התמונה נכשלה' };
  }
  if (webp.byteLength < 64) return { ok: false, error: 'פלט התמונה המכווץ ריק' };
  const hash = crypto.createHash('sha256').update(webp).digest('hex').slice(0, 12);
  const safeId = catalogId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 100);
  const key = `verified/${safeId}-${hash}.webp`;
  const put = await uploadR2Object({
    bucket: cfg.catalogBucket,
    key,
    body: webp,
    contentType: 'image/webp',
    cacheControl: 'public, max-age=31536000, immutable',
  });
  if (!put.ok) return { ok: false, error: put.error || 'העלאת התמונה נכשלה' };
  const imageUrl = buildCatalogPublicUrl(key, cfg.publicCatalogBaseUrl);
  if (supabase) {
    const { error } = await supabase
      .from('food_catalog_items')
      .update({ image_url: imageUrl, image_status: 'synced', image_updated_at: new Date().toISOString() })
      .eq('id', catalogId);
    if (error) return { ok: false, error: error.message };
  }
  return { ok: true, imageUrl };
}
