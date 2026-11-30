import { AwsClient } from 'aws4fetch';

export type PrivateMediaDriver = 'minio' | 'r2' | 'dual';

export interface R2EnvConfig {
  accountId: string;
  accessKeyId: string;
  secretAccessKey: string;
  catalogBucket: string;
  privateBucket: string;
  publicCatalogBaseUrl: string;
  configured: boolean;
  catalogConfigured: boolean;
  privateConfigured: boolean;
  privateDriver: PrivateMediaDriver;
}

const DEFAULT_R2_PUBLIC_CATALOG_URL = 'https://fitness-media.spot-base.com';

let cachedAwsClient: AwsClient | null = null;
let cachedCredSig = '';

export function getR2Config(): R2EnvConfig {
  const accountId = (process.env.CLOUDFLARE_ACCOUNT_ID || '').trim();
  const accessKeyId = (process.env.R2_ACCESS_KEY_ID || '').trim();
  const secretAccessKey = (process.env.R2_SECRET_ACCESS_KEY || '').trim();
  const catalogBucket = (process.env.R2_CATALOG_BUCKET || 'fitness-catalog-media').trim();
  const privateBucket = (process.env.R2_PRIVATE_BUCKET || 'fitness-private-media').trim();
  const rawPublic = (
    process.env.NEXT_PUBLIC_R2_PUBLIC_URL || DEFAULT_R2_PUBLIC_CATALOG_URL
  )
    .trim()
    .replace(/\/+$/, '');

  const configured = Boolean(accountId && accessKeyId && secretAccessKey);
  const catalogConfigured = Boolean(configured && catalogBucket);
  const privateConfigured = Boolean(configured && privateBucket);

  const rawDriver = (process.env.MEDIA_PRIVATE_DRIVER || '').trim().toLowerCase();
  let privateDriver: PrivateMediaDriver = 'minio';
  if (rawDriver === 'minio') {
    privateDriver = 'minio';
  } else if (rawDriver === 'r2') {
    privateDriver = privateConfigured ? 'r2' : 'minio';
  } else if (rawDriver === 'dual' || privateConfigured) {
    privateDriver = privateConfigured ? 'dual' : 'minio';
  }

  return {
    accountId,
    accessKeyId,
    secretAccessKey,
    catalogBucket,
    privateBucket,
    publicCatalogBaseUrl: rawPublic,
    configured,
    catalogConfigured,
    privateConfigured,
    privateDriver,
  };
}

function getAwsClient(cfg: R2EnvConfig): AwsClient {
  const sig = `${cfg.accountId}:${cfg.accessKeyId}:${cfg.secretAccessKey.length}`;
  if (cachedAwsClient && cachedCredSig === sig) {
    return cachedAwsClient;
  }
  cachedAwsClient = new AwsClient({
    accessKeyId: cfg.accessKeyId,
    secretAccessKey: cfg.secretAccessKey,
    service: 's3',
    region: 'auto',
  });
  cachedCredSig = sig;
  return cachedAwsClient;
}

export function sanitizeAndEncodeR2Key(rawKey: string): string | null {
  const cleaned = String(rawKey || '').trim().replace(/^\/+/, '');
  if (!cleaned || cleaned.includes('..') || cleaned.includes('\\') || /[\x00-\x1f]/.test(cleaned)) {
    return null;
  }
  return cleaned
    .split('/')
    .filter((seg) => seg.length > 0 && seg !== '.' && seg !== '..')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}

function buildS3ObjectUrl(cfg: R2EnvConfig, bucket: string, rawKey: string): string | null {
  if (!cfg.configured || !bucket) return null;
  const encodedKey = sanitizeAndEncodeR2Key(rawKey);
  if (!encodedKey) return null;
  return `https://${cfg.accountId}.r2.cloudflarestorage.com/${encodeURIComponent(bucket)}/${encodedKey}`;
}

export function buildCatalogPublicUrl(objectKey: string, overrideBaseUrl?: string): string {
  const cfg = getR2Config();
  const base = (overrideBaseUrl || cfg.publicCatalogBaseUrl || DEFAULT_R2_PUBLIC_CATALOG_URL)
    .trim()
    .replace(/\/+$/, '');
  const normalizedKey = String(objectKey || '').trim().replace(/^\/+/, '');
  return `${base}/${normalizedKey}`;
}

export function extractCatalogKeyFromPublicUrl(rawUrl?: string | null): string | null {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    const cfg = getR2Config();
    const allowedHosts = new Set<string>(['fitness-media.spot-base.com']);
    if (cfg.publicCatalogBaseUrl) {
      try {
        allowedHosts.add(new URL(cfg.publicCatalogBaseUrl).hostname.toLowerCase());
      } catch {
        // ignore invalid override url
      }
    }
    if (!allowedHosts.has(parsed.hostname.toLowerCase())) {
      return null;
    }
    const cleanPath = parsed.pathname.replace(/^\/+/, '');
    return cleanPath.startsWith('catalog/') ? cleanPath : null;
  } catch {
    return null;
  }
}

export async function createR2PresignedPutUrl(opts: {
  bucket: string;
  key: string;
  contentType: string;
  expiresSeconds?: number;
}): Promise<{ ok: boolean; url?: string; expiresSeconds?: number; error?: string }> {
  const cfg = getR2Config();
  const objectUrl = buildS3ObjectUrl(cfg, opts.bucket, opts.key);
  if (!objectUrl) {
    return { ok: false, error: 'Cloudflare R2 אינו מוגדר בשרת' };
  }

  const expires = Math.min(300, Math.max(30, Math.round(opts.expiresSeconds ?? 120)));
  const client = getAwsClient(cfg);

  try {
    const req = new Request(`${objectUrl}?X-Amz-Expires=${expires}`, {
      method: 'PUT',
      headers: {
        'Content-Type': opts.contentType,
      },
    });
    const signed = await client.sign(req, {
      aws: {
        signQuery: true,
        allHeaders: true,
      },
    });
    return { ok: true, url: signed.url.toString(), expiresSeconds: expires };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'שגיאה בחתימת כתובת העלאה ל-R2',
    };
  }
}

export async function createR2PresignedGetUrl(opts: {
  bucket: string;
  key: string;
  expiresSeconds?: number;
}): Promise<{ ok: boolean; url?: string; expiresSeconds?: number; error?: string }> {
  const cfg = getR2Config();
  const objectUrl = buildS3ObjectUrl(cfg, opts.bucket, opts.key);
  if (!objectUrl) {
    return { ok: false, error: 'Cloudflare R2 אינו מוגדר בשרת' };
  }

  const expires = Math.min(3600, Math.max(60, Math.round(opts.expiresSeconds ?? 900)));
  const client = getAwsClient(cfg);

  try {
    const req = new Request(`${objectUrl}?X-Amz-Expires=${expires}`, {
      method: 'GET',
    });
    const signed = await client.sign(req, {
      aws: {
        signQuery: true,
      },
    });
    return { ok: true, url: signed.url.toString(), expiresSeconds: expires };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'שגיאה בחתימת כתובת צפייה ב-R2',
    };
  }
}

export async function uploadR2Object(opts: {
  bucket: string;
  key: string;
  body: Buffer | Uint8Array;
  contentType: string;
  cacheControl?: string;
  timeoutMs?: number;
}): Promise<{ ok: boolean; etag?: string; error?: string }> {
  const cfg = getR2Config();
  const objectUrl = buildS3ObjectUrl(cfg, opts.bucket, opts.key);
  if (!objectUrl) {
    return { ok: false, error: 'Cloudflare R2 אינו מוגדר בשרת' };
  }

  const client = getAwsClient(cfg);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 15_000);

  try {
    const payloadBytes = new Uint8Array(opts.body.buffer, opts.body.byteOffset, opts.body.byteLength);
    const headers: Record<string, string> = {
      'Content-Type': opts.contentType,
      // R2 answers 411 (MissingContentLength) to PUTs without it; set it explicitly (and sign it) instead of
      // relying on the runtime to derive it from the body.
      'Content-Length': String(payloadBytes.byteLength),
    };
    if (opts.cacheControl) {
      headers['Cache-Control'] = opts.cacheControl;
    }

    const res = await client.fetch(objectUrl, {
      method: 'PUT',
      headers,
      body: payloadBytes as unknown as BodyInit,
      signal: controller.signal,
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      return {
        ok: false,
        error: `R2 PUT failed (${res.status}): ${txt.slice(0, 400)}`,
      };
    }
    return {
      ok: true,
      etag: res.headers.get('etag') || undefined,
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'R2 PUT request failed',
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function headR2Object(
  bucket: string,
  key: string,
  timeoutMs = 8_000
): Promise<{
  ok: boolean;
  exists: boolean;
  sizeBytes?: number;
  contentType?: string;
  etag?: string;
  error?: string;
}> {
  const cfg = getR2Config();
  const objectUrl = buildS3ObjectUrl(cfg, bucket, key);
  if (!objectUrl) {
    return { ok: false, exists: false, error: 'R2 not configured' };
  }

  const client = getAwsClient(cfg);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await client.fetch(objectUrl, {
      method: 'HEAD',
      signal: controller.signal,
      cache: 'no-store',
    });
    if (res.status === 404) {
      return { ok: true, exists: false };
    }
    if (!res.ok) {
      return { ok: false, exists: false, error: `R2 HEAD failed (${res.status})` };
    }
    const lenHeader = res.headers.get('content-length');
    const sizeBytes = lenHeader !== null && /^\d+$/.test(lenHeader) ? Number(lenHeader) : undefined;
    return {
      ok: true,
      exists: true,
      sizeBytes,
      contentType: res.headers.get('content-type') || undefined,
      etag: res.headers.get('etag') || undefined,
    };
  } catch (err) {
    return {
      ok: false,
      exists: false,
      error: err instanceof Error ? err.message : 'R2 HEAD failed',
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function getR2ObjectWithLimit(
  bucket: string,
  key: string,
  opts: { maxBytes?: number; timeoutMs?: number } = {}
): Promise<{
  ok: boolean;
  buffer?: Buffer;
  contentType?: string;
  notFound?: boolean;
  oversized?: boolean;
  error?: string;
}> {
  const cfg = getR2Config();
  const objectUrl = buildS3ObjectUrl(cfg, bucket, key);
  if (!objectUrl) {
    return { ok: false, error: 'R2 not configured' };
  }

  const maxBytes = opts.maxBytes ?? 4_000_000;
  const client = getAwsClient(cfg);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 12_000);

  try {
    const res = await client.fetch(objectUrl, {
      method: 'GET',
      signal: controller.signal,
      cache: 'no-store',
    });

    if (res.status === 404) {
      return { ok: false, notFound: true, error: 'Object not found in R2' };
    }
    if (!res.ok) {
      return { ok: false, error: `R2 GET failed (${res.status})` };
    }

    const lenHeader = res.headers.get('content-length');
    if (lenHeader !== null && /^\d+$/.test(lenHeader) && Number(lenHeader) > maxBytes) {
      await res.body?.cancel().catch(() => {});
      return {
        ok: false,
        oversized: true,
        error: `אובייקט חורג ממגבלת הגודל (${lenHeader} bytes)`,
      };
    }

    if (!res.body) {
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.byteLength > maxBytes) {
        return { ok: false, oversized: true, error: 'אובייקט חורג ממגבלת הגודל' };
      }
      return {
        ok: true,
        buffer: buf,
        contentType: res.headers.get('content-type') || undefined,
      };
    }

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
          return {
            ok: false,
            oversized: true,
            error: `אובייקט חורג ממגבלת הגודל (${maxBytes} bytes)`,
          };
        }
        chunks.push(value);
      }
    }

    const buffer = Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength)));
    return {
      ok: true,
      buffer,
      contentType: res.headers.get('content-type') || undefined,
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'R2 GET failed',
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function deleteR2Object(
  bucket: string,
  key: string,
  timeoutMs = 8_000
): Promise<{ ok: boolean; error?: string }> {
  const cfg = getR2Config();
  const objectUrl = buildS3ObjectUrl(cfg, bucket, key);
  if (!objectUrl) {
    return { ok: false, error: 'R2 not configured' };
  }

  const client = getAwsClient(cfg);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await client.fetch(objectUrl, {
      method: 'DELETE',
      signal: controller.signal,
    });
    if (res.ok || res.status === 404 || res.status === 204) {
      return { ok: true };
    }
    return { ok: false, error: `R2 DELETE failed (${res.status})` };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'R2 DELETE failed',
    };
  } finally {
    clearTimeout(timer);
  }
}
