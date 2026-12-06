export type MealMediaUploadKind =
  | 'meal'
  | 'preset'
  | 'custom_food'
  | 'ai_job'
  | 'tool'
  | 'meal_chat';

function decodeDataUrlToBlob(dataUrl: string): {
  blob: Blob;
  mimeType: string;
} | null {
  const match = dataUrl.match(
    /^data:(image\/(?:jpeg|jpg|png|webp|heic|heif));base64,([A-Za-z0-9+/=\s]+)$/i
  );
  if (!match) return null;
  const rawMime = match[1].toLowerCase();
  const mimeType = rawMime === 'image/jpg' ? 'image/jpeg' : rawMime;
  const base64 = match[2].replace(/\s+/g, '');
  if (!base64) return null;

  const binary = atob(base64);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return {
    blob: new Blob([bytes], { type: mimeType }),
    mimeType,
  };
}

function uploadBlobDirectViaXhr(
  signedUrl: string,
  blob: Blob,
  mimeType: string,
  timeoutMs: number,
  uploadMode: 'r2-raw' | 'supabase-form' = 'supabase-form'
): Promise<boolean> {
  return new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', signedUrl, true);
    xhr.timeout = timeoutMs;

    xhr.onload = () => {
      resolve(xhr.status >= 200 && xhr.status < 300);
    };
    xhr.onerror = () => resolve(false);
    xhr.ontimeout = () => resolve(false);

    if (uploadMode === 'r2-raw') {
      // Cloudflare R2 Presigned PUT: אסור לשלוח x-upsert או FormData; שולחים Raw Blob עם Content-Type תואם לחתימה
      xhr.setRequestHeader('Content-Type', mimeType);
      xhr.send(blob);
      return;
    }

    xhr.setRequestHeader('x-upsert', 'true');
    const ext =
      mimeType === 'image/webp'
        ? 'webp'
        : mimeType === 'image/png'
        ? 'png'
        : mimeType === 'image/heic'
        ? 'heic'
        : mimeType === 'image/heif'
        ? 'heif'
        : 'jpg';
    const formData = new FormData();
    formData.append('cacheControl', '31536000');
    const fileObj = new File([blob], `meal.${ext}`, { type: mimeType });
    formData.append('', fileObj);
    xhr.send(formData);
  });
}

/**
 * Uploads a compressed chat image Blob directly to R2 / private storage.
 * Strictly never falls back to inline Base64 to protect Vercel FOT and JSONB row size.
 */
export async function uploadChatImageBlobToStorage(
  blob: Blob,
  opts: {
    traineeId: string;
    timeoutMs?: number;
  }
): Promise<{ ok: true; mediaUrl: string; mimeType: string } | { ok: false; error: string }> {
  if (!opts.traineeId) {
    return { ok: false, error: 'חסר מזהה מתאמן להעלאת תמונה' };
  }
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return { ok: false, error: 'אין חיבור לרשת — התמונה נשמרה בטיוטה ותוכל לנסות שוב' };
  }

  const rawType = (blob.type || 'image/jpeg').toLowerCase().trim();
  const mimeType = rawType === 'image/jpg' ? 'image/jpeg' : rawType;
  const timeoutMs = opts.timeoutMs ?? 15_000;

  try {
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), 8_500) : null;

    let signRes: Response;
    try {
      signRes = await fetch('/api/media/sign-upload', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        signal: ctrl?.signal,
        body: JSON.stringify({
          kind: 'meal_chat',
          traineeId: opts.traineeId,
          contentType: mimeType,
          byteSize: blob.size,
        }),
      });
    } finally {
      if (timer) clearTimeout(timer);
    }

    const signJson = (await signRes.json().catch(() => null)) as {
      ok?: boolean;
      error?: string;
      signedUrl?: string;
      mediaUrl?: string;
      uploadMode?: 'r2-raw' | 'supabase-form';
      mimeType?: string;
    } | null;

    if (!signRes.ok || !signJson?.ok || !signJson.signedUrl || !signJson.mediaUrl) {
      return {
        ok: false,
        error: signJson?.error || 'אחסון התמונות אינו זמין כרגע — ניתן לנסות שוב בעוד רגע',
      };
    }

    const effectiveMime = signJson.mimeType || mimeType;
    const uploaded = await uploadBlobDirectViaXhr(
      signJson.signedUrl,
      blob,
      effectiveMime,
      timeoutMs,
      signJson.uploadMode === 'r2-raw' ? 'r2-raw' : 'supabase-form'
    );

    if (!uploaded) {
      return {
        ok: false,
        error: 'העלאת התמונה לאחסון נכשלה — לחץ לניסיון חוזר',
      };
    }

    return { ok: true, mediaUrl: signJson.mediaUrl, mimeType: effectiveMime };
  } catch {
    return { ok: false, error: 'שגיאת תקשורת בהעלאת התמונה' };
  }
}

/**
 * מעלה DataURL דחוס ל-Cloudflare R2 (או MinIO כגיבוי) ומחזיר קישור קצר `/api/media/view?path=...`.
 * אם Storage אינו זמין או שהמכשיר במצב Offline, מחזיר את ה-DataURL המקורי כ-Fallback שקט כדי לא לעכב שמירת ארוחה.
 */
export async function uploadCompressedDataUrlToStorage(
  dataUrl: string,
  opts: {
    kind: MealMediaUploadKind;
    traineeId?: string;
    timeoutMs?: number;
  }
): Promise<string> {
  if (!dataUrl || typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/')) {
    return dataUrl;
  }
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return dataUrl;
  }

  const decoded = decodeDataUrlToBlob(dataUrl);
  if (!decoded) return dataUrl;

  const timeoutMs = opts.timeoutMs ?? 12_000;
  try {
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), 7_500) : null;

    let signRes: Response;
    try {
      signRes = await fetch('/api/media/sign-upload', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        signal: ctrl?.signal,
        body: JSON.stringify({
          kind: opts.kind,
          traineeId: opts.traineeId,
          contentType: decoded.mimeType,
          byteSize: decoded.blob.size,
        }),
      });
    } finally {
      if (timer) clearTimeout(timer);
    }

    if (!signRes.ok) {
      return dataUrl;
    }

    const signJson = (await signRes.json().catch(() => null)) as {
      ok?: boolean;
      signedUrl?: string;
      mediaUrl?: string;
      uploadMode?: 'r2-raw' | 'supabase-form';
      mimeType?: string;
    } | null;

    if (!signJson?.ok || !signJson.signedUrl || !signJson.mediaUrl) {
      return dataUrl;
    }

    const uploaded = await uploadBlobDirectViaXhr(
      signJson.signedUrl,
      decoded.blob,
      signJson.mimeType || decoded.mimeType,
      timeoutMs,
      signJson.uploadMode === 'r2-raw' ? 'r2-raw' : 'supabase-form'
    );
    return uploaded ? signJson.mediaUrl : dataUrl;
  } catch {
    return dataUrl;
  }
}
