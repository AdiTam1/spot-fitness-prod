import { NextRequest, NextResponse } from 'next/server';
import { waitUntil } from '@vercel/functions';
import { authenticateActiveSession } from '@/lib/liveAuth';
import { authorizeTraineeAiTargetOnServer } from '@/lib/serverStore';
import {
  canSessionAccessMediaPath,
  downloadMealMediaFromStorage,
  isValidMediaObjectPath,
  mirrorPrivateMediaBufferToR2,
  resolveDirectR2MediaViewRedirectUrl,
} from '@/lib/mediaServer';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const fetchCache = 'force-no-store';

export async function GET(request: NextRequest) {
  const auth = await authenticateActiveSession(request);
  if (!auth.ok) {
    return auth.response;
  }
  const session = auth.session;

  const rawPath = (request.nextUrl.searchParams.get('path') || '').trim();
  if (!isValidMediaObjectPath(rawPath)) {
    return NextResponse.json({ error: 'נתיב מדיה לא תקין' }, { status: 400 });
  }

  const allowed = await canSessionAccessMediaPath(
    session,
    rawPath,
    async (traineeId) => {
      const check = await authorizeTraineeAiTargetOnServer(session, traineeId);
      return check.ok;
    }
  );
  if (!allowed) {
    return NextResponse.json(
      { error: 'אין הרשאה לצפות בתמונה זו' },
      { status: 403 }
    );
  }

  // raw=1: the bytes from this origin, for code that has to read the pixels (copying a photo to the device clipboard)
  const wantsRaw = request.nextUrl.searchParams.get('raw') === '1';
  const directRedirect = wantsRaw ? null : await resolveDirectR2MediaViewRedirectUrl(rawPath);
  if (directRedirect) {
    return NextResponse.redirect(directRedirect.url, {
      status: 307,
      headers: {
        'Cache-Control': 'private, max-age=600',
        Vary: 'Cookie',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  }

  const etag = `"spot-media:${rawPath}"`;
  if (request.headers.get('if-none-match') === etag) {
    return new NextResponse(null, {
      status: 304,
      headers: {
        ETag: etag,
        'Cache-Control': 'private, max-age=31536000, immutable',
        Vary: 'Cookie',
      },
    });
  }

  const dl = await downloadMealMediaFromStorage(rawPath);
  if (!dl.ok || !dl.buffer) {
    const errStatus = dl.notFound
      ? 404
      : dl.oversized
      ? 413
      : dl.invalidMime
      ? 415
      : 503;
    return NextResponse.json(
      { error: dl.error || (dl.notFound ? 'התמונה לא נמצאה' : 'שגיאה בטעינת התמונה') },
      { status: errStatus }
    );
  }

  if (dl.storageBackend === 'minio') {
    const mirrorTask = mirrorPrivateMediaBufferToR2(
      rawPath,
      dl.buffer,
      dl.mimeType || 'image/jpeg'
    );
    try {
      waitUntil(mirrorTask);
    } catch {
      void mirrorTask.catch(() => {});
    }
  }

  return new NextResponse(new Uint8Array(dl.buffer), {
    status: 200,
    headers: {
      'Content-Type': dl.mimeType || 'image/jpeg',
      'Content-Length': String(dl.buffer.byteLength),
      'Cache-Control': 'private, max-age=31536000, immutable',
      Vary: 'Cookie',
      ETag: etag,
      'X-Content-Type-Options': 'nosniff',
      'Cross-Origin-Resource-Policy': 'same-origin',
    },
  });
}
