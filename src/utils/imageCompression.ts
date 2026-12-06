async function compressImageWithLimit(
  file: File,
  maxWidth: number,
  quality: number,
  maxUrlLength: number,
  fallbackWidth: number,
  fallbackQuality: number
): Promise<{ dataUrl: string; sizeKB: number; formatLabel: 'WebP' | 'JPEG' }> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = (e) => {
      const img = new Image();
      img.onload = () => {
        const encode = (wLimit: number, q: number) => {
          let width = img.width;
          let height = img.height;
          if (width > wLimit) {
            height = Math.round((height * wLimit) / width);
            width = wLimit;
          }
          const canvas = document.createElement('canvas');
          canvas.width = width;
          canvas.height = height;
          try {
            const ctx = canvas.getContext('2d');
            if (!ctx) return null;
            ctx.drawImage(img, 0, 0, width, height);

            // חלק מהדפדפנים (בעיקר iOS Safari) עלולים להחזיר PNG ענק במקום WebP - נעבור ל-JPEG אם WebP לא נוצר
            const webpUrl = canvas.toDataURL('image/webp', q);
            if (webpUrl.startsWith('data:image/webp')) {
              return { url: webpUrl, formatLabel: 'WebP' as const };
            }
            const jpegUrl = canvas.toDataURL('image/jpeg', q);
            return { url: jpegUrl, formatLabel: 'JPEG' as const };
          } finally {
            canvas.width = 0;
            canvas.height = 0;
          }
        };

        let result = encode(maxWidth, quality);
        if (!result) {
          reject(new Error('Canvas context unavailable'));
          return;
        }

        if (result.url.length > maxUrlLength) {
          const smaller = encode(fallbackWidth, fallbackQuality);
          if (smaller) result = smaller;
        }

        const approxBytes = Math.round((result.url.length * 3) / 4);
        resolve({
          dataUrl: result.url,
          sizeKB: Math.max(1, Math.round(approxBytes / 1024)),
          formatLabel: result.formatLabel,
        });
      };
      img.onerror = () => reject(new Error('Failed to decode image'));
      img.src = e.target?.result as string;
    };
    reader.onerror = () => reject(new Error('Failed to read file'));
    reader.readAsDataURL(file);
  });
}

function canvasToBlob(
  canvas: HTMLCanvasElement,
  mimeType: 'image/webp' | 'image/jpeg',
  quality: number
): Promise<Blob | null> {
  return new Promise((resolve) => {
    try {
      canvas.toBlob((blob) => resolve(blob), mimeType, quality);
    } catch {
      resolve(null);
    }
  });
}

/**
 * Compresses a chat image directly to a Blob using ObjectURL + canvas.toBlob (no DataURL bloat)
 * and releases canvas backing memory immediately in finally to avoid iOS Safari VRAM crashes.
 */
export async function compressChatImageToBlob(
  file: File,
  maxTargetBytes = 220_000
): Promise<{
  blob: Blob;
  mimeType: 'image/webp' | 'image/jpeg';
  sizeKB: number;
  formatLabel: 'WebP' | 'JPEG';
}> {
  if (typeof URL === 'undefined' || typeof document === 'undefined') {
    throw new Error('דחיסת תמונה זמינה רק בדפדפן');
  }

  const objectUrl = URL.createObjectURL(file);
  const canvas = document.createElement('canvas');
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => {
        if (!el.width || !el.height) {
          reject(new Error('ממדי התמונה אינם תקינים'));
          return;
        }
        resolve(el);
      };
      el.onerror = () =>
        reject(
          new Error(
            'לא ניתן לפענח תמונה זו בדפדפן (במכשירי אייפון מומלץ לבחור תמונת JPG/PNG או לצלם ישירות מהמצלמה)'
          )
        );
      el.src = objectUrl;
    });

    const attempts: Array<{ width: number; quality: number }> = [
      { width: 1080, quality: 0.78 },
      { width: 920, quality: 0.72 },
      { width: 780, quality: 0.62 },
      { width: 640, quality: 0.52 },
    ];

    let preferredMime: 'image/webp' | 'image/jpeg' = 'image/webp';
    let bestBlob: Blob | null = null;
    let bestMime: 'image/webp' | 'image/jpeg' = 'image/jpeg';

    for (let i = 0; i < attempts.length; i++) {
      const { width: wLimit, quality } = attempts[i];
      let w = img.width;
      let h = img.height;
      if (w > wLimit) {
        h = Math.max(1, Math.round((h * wLimit) / w));
        w = wLimit;
      }
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('Canvas context unavailable');
      ctx.clearRect(0, 0, w, h);
      ctx.drawImage(img, 0, 0, w, h);

      let blob = await canvasToBlob(canvas, preferredMime, quality);
      if (!blob || (preferredMime === 'image/webp' && blob.type !== 'image/webp')) {
        preferredMime = 'image/jpeg';
        blob = await canvasToBlob(canvas, 'image/jpeg', quality);
      }

      if (blob && (blob.type === 'image/webp' || blob.type === 'image/jpeg')) {
        bestBlob = blob;
        bestMime = blob.type === 'image/webp' ? 'image/webp' : 'image/jpeg';
        if (blob.size <= maxTargetBytes) {
          break;
        }
      }
    }

    if (!bestBlob) {
      throw new Error('דחיסת התמונה נכשלה');
    }

    return {
      blob: bestBlob,
      mimeType: bestMime,
      sizeKB: Math.max(1, Math.round(bestBlob.size / 1024)),
      formatLabel: bestMime === 'image/webp' ? 'WebP' : 'JPEG',
    };
  } finally {
    URL.revokeObjectURL(objectUrl);
    canvas.width = 0;
    canvas.height = 0;
  }
}

/**
 * דחיסת תמונות ארוחה בצד הלקוח (Client-side WebP / JPEG Compression)
 * מקטינה תמונות מצלמה מ-4MB~ ל-80-250KB כדי לחסוך נפח ולהאיץ את השליחה ל-Gemini Vision API.
 */
export async function compressMealImage(
  file: File,
  maxWidth = 800,
  quality = 0.72
): Promise<{ dataUrl: string; sizeKB: number; formatLabel: 'WebP' | 'JPEG' }> {
  return compressImageWithLimit(file, maxWidth, quality, 600_000, 640, 0.58);
}

/**
 * דחיסת תמונת מוצר אישי מוקטנת ומהירה לשמירה בספריית המוצרים.
 */
export async function compressProductImage(
  file: File
): Promise<{ dataUrl: string; sizeKB: number; formatLabel: 'WebP' | 'JPEG' }> {
  return compressImageWithLimit(file, 360, 0.74, 140_000, 240, 0.58);
}
