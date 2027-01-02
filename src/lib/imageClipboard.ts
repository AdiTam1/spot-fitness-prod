import { Capacitor, registerPlugin } from '@capacitor/core';
import { isNativeAndroidApp } from './capacitorSteps';

interface SpotClipboardPlugin {
  /** JPEG bytes, base64 without the `data:` prefix. */
  copyImage(options: { base64: string }): Promise<void>;
}

const SpotClipboard = typeof window !== 'undefined' ? registerPlugin<SpotClipboardPlugin>('SpotClipboard') : null;

/**
 * The address to READ a photo's pixels from. `/api/media/view` normally redirects to a signed R2 link, and a canvas may
 * not read an image of another origin, so `raw=1` asks our server for the bytes themselves.
 */
export function readablePhotoUrl(url: string): string {
  return url.startsWith('/api/media/view?') ? `${url}&raw=1` : url;
}

async function drawPhoto(url: string): Promise<HTMLCanvasElement> {
  const img = new Image();
  if (/^https?:/i.test(url)) img.crossOrigin = 'anonymous';
  img.src = readablePhotoUrl(url);
  await img.decode();
  const canvas = document.createElement('canvas');
  canvas.width = img.naturalWidth;
  canvas.height = img.naturalHeight;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('no canvas');
  ctx.drawImage(img, 0, 0);
  return canvas;
}

/**
 * Put one photo on the device's clipboard, for other apps. Best effort: the in-app copy does not depend on it, so this
 * never throws and says `false` when the photo is not there (old browser, Android app without the native plugin).
 * Call it directly from the tap: Safari refuses a clipboard write that starts after an `await`.
 */
export async function copyPhotoToDevice(url: string): Promise<boolean> {
  try {
    if (isNativeAndroidApp()) {
      // the WebView's own clipboard takes text only, even when it reports success for an image
      if (!SpotClipboard || !Capacitor.isPluginAvailable('SpotClipboard')) return false;
      const canvas = await drawPhoto(url);
      await SpotClipboard.copyImage({ base64: canvas.toDataURL('image/jpeg', 0.92).split(',')[1] });
      return true;
    }
    if (typeof ClipboardItem === 'undefined' || !navigator.clipboard?.write) return false;
    const png = drawPhoto(url).then(
      (canvas) =>
        new Promise<Blob>((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('no image'))), 'image/png'))
    );
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
    return true;
  } catch {
    return false;
  }
}
