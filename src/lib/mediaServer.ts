import { isSupabaseConfigured, supabase } from '@/lib/supabase';
import { AuthSessionUser } from '@/types/nutrition';
import {
  createR2PresignedGetUrl,
  deleteR2Object,
  getR2Config,
  getR2ObjectWithLimit,
  headR2Object,
  uploadR2Object,
} from '@/lib/r2Storage';

export const MEAL_MEDIA_BUCKET = 'meal-media';
export const MAX_MEAL_MEDIA_BYTES = 3_500_000; // 3.5 MB (תואם לתקרת 4.5MB ב-Vercel ולקלט AI Vision)

export const SAFE_MEDIA_PATH_RE =
  /^(trainees|coaches)\/[a-zA-Z0-9_-]{3,80}\/[a-z_]{3,24}\/[a-zA-Z0-9_-]{4,80}(?:\/[a-zA-Z0-9._-]{4,80})?\.(jpg|jpeg|webp|png|heic|heif)$/i;

declare global {
  // eslint-disable-next-line no-var
  var __spotMealMediaBucketReady: boolean | undefined;
}

export function getHasServiceRoleKeyForMedia(): boolean {
  return Boolean(process.env.SUPABASE_SERVICE_ROLE_KEY?.trim());
}

export function extFromMediaMimeType(mimeType: string): string {
  const normalized = mimeType.toLowerCase().trim();
  if (normalized === 'image/webp') return 'webp';
  if (normalized === 'image/png') return 'png';
  if (normalized === 'image/heic') return 'heic';
  if (normalized === 'image/heif') return 'heif';
  return 'jpg';
}

export function mimeTypeFromMediaPath(objectPath: string): string {
  const lower = objectPath.toLowerCase();
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.heic')) return 'image/heic';
  if (lower.endsWith('.heif')) return 'image/heif';
  return 'image/jpeg';
}

export function isValidMediaObjectPath(objectPath: string): boolean {
  if (!objectPath || objectPath.includes('..') || objectPath.startsWith('/')) {
    return false;
  }
  return SAFE_MEDIA_PATH_RE.test(objectPath);
}

/**
 * מחלץ את הנתיב הבטוח של האובייקט מתוך כתובת /api/media/view?path=...
 */
export function extractMediaPathFromUrl(rawUrl?: string | null): string | null {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed.startsWith('/api/media/view') && !/^https?:\/\/[^/]+\/api\/media\/view/i.test(trimmed)) {
    return null;
  }
  try {
    const parsed = new URL(trimmed, 'http://spot.local');
    const pathParam = parsed.searchParams.get('path') || '';
    const decoded = pathParam.trim();
    return isValidMediaObjectPath(decoded) ? decoded : null;
  } catch {
    return null;
  }
}

export function buildMediaViewUrl(objectPath: string): string {
  return `/api/media/view?path=${encodeURIComponent(objectPath)}`;
}

export function isSupportedMealPhotoUrl(rawUrl?: string | null): boolean {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.endsWith(',DEMO')) return false;
  if (trimmed.startsWith('data:image/')) return true;
  if (/^https?:\/\//i.test(trimmed)) return true;
  return Boolean(extractMediaPathFromUrl(trimmed));
}

export async function ensurePrivateMealMediaBucketIfPossible(): Promise<{
  ok: boolean;
  error?: string;
}> {
  if (!isSupabaseConfigured || !supabase) {
    return { ok: false, error: 'Supabase Storage אינו מוגדר' };
  }
  if (!getHasServiceRoleKeyForMedia()) {
    return {
      ok: false,
      error: 'נדרש SUPABASE_SERVICE_ROLE_KEY ליצירה וגישה ל-Bucket פרטי',
    };
  }
  if (globalThis.__spotMealMediaBucketReady) {
    return { ok: true };
  }

  const { data: existing, error: getErr } = await supabase.storage.getBucket(
    MEAL_MEDIA_BUCKET
  );
  if (!getErr && existing) {
    if (existing.public) {
      await supabase.storage
        .updateBucket(MEAL_MEDIA_BUCKET, {
          public: false,
          fileSizeLimit: MAX_MEAL_MEDIA_BYTES,
          allowedMimeTypes: [
            'image/jpeg',
            'image/webp',
            'image/png',
            'image/heic',
            'image/heif',
          ],
        })
        .catch(() => {});
    }
    globalThis.__spotMealMediaBucketReady = true;
    return { ok: true };
  }

  const { error: createErr } = await supabase.storage.createBucket(
    MEAL_MEDIA_BUCKET,
    {
      public: false,
      fileSizeLimit: MAX_MEAL_MEDIA_BYTES,
      allowedMimeTypes: [
        'image/jpeg',
        'image/webp',
        'image/png',
        'image/heic',
        'image/heif',
      ],
    }
  );
  if (createErr && !/already exists/i.test(createErr.message || '')) {
    return {
      ok: false,
      error: `שגיאה ביצירת Bucket "${MEAL_MEDIA_BUCKET}": ${createErr.message}`,
    };
  }

  globalThis.__spotMealMediaBucketReady = true;
  return { ok: true };
}

export function detectSafeImageMimeFromBuffer(buf: Buffer): string | null {
  if (!buf || buf.length < 12) return null;
  // Reject text/XML/HTML/SVG payloads explicitly
  const headText = buf.subarray(0, Math.min(buf.length, 64)).toString('utf8').trimStart().toLowerCase();
  if (headText.startsWith('<svg') || headText.startsWith('<?xml') || headText.startsWith('<!doctype') || headText.startsWith('<html')) {
    return null;
  }
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return 'image/png';
  }
  // WebP: RIFF....WEBP
  if (
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return 'image/webp';
  }
  // HEIC / HEIF ISO Base Media File Format: ....ftyp<brand>
  if (buf[4] === 0x66 && buf[5] === 0x74 && buf[6] === 0x79 && buf[7] === 0x70) {
    const brand = buf.subarray(8, 12).toString('ascii').toLowerCase();
    if (brand === 'mif1' || brand === 'msf1') return 'image/heif';
    if (
      brand === 'heic' ||
      brand === 'heix' ||
      brand === 'hevc' ||
      brand === 'hevx'
    ) {
      return 'image/heic';
    }
  }
  return null;
}

export async function canSessionAccessMediaPath(
  session: AuthSessionUser,
  objectPath: string,
  authorizeTraineeAccess: (traineeId: string) => Promise<boolean>
): Promise<boolean> {
  if (!isValidMediaObjectPath(objectPath)) return false;
  if (objectPath.startsWith('coaches/')) {
    const coachMatch = objectPath.match(
      /^coaches\/([a-zA-Z0-9_-]{3,80})\/([a-z_]{3,24})\//
    );
    if (!coachMatch) return false;
    const ownerCoachId = coachMatch[1];
    const kind = coachMatch[2];
    if (kind === 'custom_food' || kind === 'tool') {
      return true;
    }
    return session.role === 'admin' || session.id === ownerCoachId;
  }
  const match = objectPath.match(/^trainees\/([a-zA-Z0-9_-]{3,80})\//);
  if (!match) return false;
  const ownerTraineeId = match[1];
  if (session.role === 'trainee') {
    return session.id === ownerTraineeId;
  }
  if (session.role === 'admin') {
    return true;
  }
  return authorizeTraineeAccess(ownerTraineeId);
}

/** Storage seam for in-process tests (the local-file store has no object storage). Never set in production. */
let mealMediaDownloadOverride: ((objectPath: string) => Promise<{ buffer: Buffer; mime: string } | null>) | null = null;
export function setMealMediaDownloadForTests(
  fn: ((objectPath: string) => Promise<{ buffer: Buffer; mime: string } | null>) | null
) {
  mealMediaDownloadOverride = fn;
}

export async function downloadMealMediaFromStorage(objectPath: string): Promise<{
  ok: boolean;
  buffer?: Buffer;
  mimeType?: string;
  notFound?: boolean;
  oversized?: boolean;
  invalidMime?: boolean;
  storageBackend?: 'r2' | 'minio';
  error?: string;
}> {
  if (!isValidMediaObjectPath(objectPath)) {
    return { ok: false, error: 'נתיב קובץ אינו תקין' };
  }
  if (mealMediaDownloadOverride) {
    const hit = await mealMediaDownloadOverride(objectPath);
    return hit ? { ok: true, buffer: hit.buffer, mimeType: hit.mime } : { ok: false, notFound: true };
  }

  const cfg = getR2Config();
  const driver = cfg.privateDriver;

  // 1) קריאה ראשונית מ-Cloudflare R2 Private Bucket (עם מגבלת גודל בזרם ואימות Magic Bytes)
  if ((driver === 'r2' || driver === 'dual') && cfg.privateConfigured) {
    const r2Res = await getR2ObjectWithLimit(cfg.privateBucket, objectPath, {
      maxBytes: MAX_MEAL_MEDIA_BYTES,
      timeoutMs: 12_000,
    });

    if (r2Res.oversized) {
      void deleteR2Object(cfg.privateBucket, objectPath).catch(() => {});
      return {
        ok: false,
        oversized: true,
        error: r2Res.error || 'קובץ התמונה חורג ממגבלת 3.5MB',
      };
    }

    if (r2Res.ok && r2Res.buffer) {
      const sniffedMime = detectSafeImageMimeFromBuffer(r2Res.buffer);
      if (!sniffedMime) {
        void deleteR2Object(cfg.privateBucket, objectPath).catch(() => {});
        return {
          ok: false,
          invalidMime: true,
          error: 'קובץ התמונה פגום או מסוג לא נתמך',
        };
      }
      return {
        ok: true,
        buffer: r2Res.buffer,
        mimeType: sniffedMime || mimeTypeFromMediaPath(objectPath),
        storageBackend: 'r2',
      };
    }

    if (driver === 'r2' || !r2Res.notFound) {
      if (driver === 'r2') {
        return {
          ok: false,
          notFound: r2Res.notFound,
          error: r2Res.error || 'Download failed from R2',
        };
      }
    }
  }

  // 2) נתיב MinIO / Supabase Storage (Dual-Read fallback לתמונות ישנות או כשאין R2)
  if (!isSupabaseConfigured || !supabase) {
    return { ok: false, notFound: true, error: 'קובץ או אחסון אינם זמינים' };
  }
  const { data, error } = await supabase.storage
    .from(MEAL_MEDIA_BUCKET)
    .download(objectPath);
  if (error || !data) {
    const msg = error?.message || '';
    const isNotFound = /not found|no such|404|object not found/i.test(msg);
    return { ok: false, notFound: isNotFound, error: msg || 'Download failed' };
  }
  const arrayBuf = await data.arrayBuffer();
  if (arrayBuf.byteLength > MAX_MEAL_MEDIA_BYTES) {
    return { ok: false, oversized: true, error: 'קובץ התמונה חורג ממגבלת 3.5MB' };
  }
  const buffer = Buffer.from(arrayBuf);
  const sniffedMime = detectSafeImageMimeFromBuffer(buffer);
  if (!sniffedMime) {
    return { ok: false, invalidMime: true, error: 'קובץ התמונה פגום או מסוג לא נתמך' };
  }
  return {
    ok: true,
    buffer,
    mimeType: sniffedMime || mimeTypeFromMediaPath(objectPath),
    storageBackend: 'minio',
  };
}

/**
 * מחזיר URL חתום ישירות מ-Cloudflare R2 לצפייה בתמונה פרטית (Redirect קל במקום להזרים MB דרך Vercel).
 */
export async function resolveDirectR2MediaViewRedirectUrl(
  objectPath: string
): Promise<{ url: string; expiresSeconds: number } | null> {
  if (!isValidMediaObjectPath(objectPath)) return null;
  const cfg = getR2Config();
  if (!cfg.privateConfigured || cfg.privateDriver === 'minio') {
    return null;
  }

  if (cfg.privateDriver === 'dual') {
    const probe = await headR2Object(cfg.privateBucket, objectPath, 2500);
    if (!probe.ok || !probe.exists) {
      return null;
    }
  }

  const signed = await createR2PresignedGetUrl({
    bucket: cfg.privateBucket,
    key: objectPath,
    expiresSeconds: 900,
  });
  if (!signed.ok || !signed.url) return null;
  return {
    url: signed.url,
    expiresSeconds: signed.expiresSeconds || 900,
  };
}

export async function mirrorPrivateMediaBufferToR2(
  objectPath: string,
  buffer: Buffer,
  mimeType: string
): Promise<void> {
  if (!isValidMediaObjectPath(objectPath)) return;
  const cfg = getR2Config();
  if (!cfg.privateConfigured || cfg.privateDriver === 'minio') return;
  await uploadR2Object({
    bucket: cfg.privateBucket,
    key: objectPath,
    body: buffer,
    contentType: mimeType || mimeTypeFromMediaPath(objectPath),
    cacheControl: 'private, max-age=31536000, immutable',
    timeoutMs: 10_000,
  }).catch(() => {});
}
