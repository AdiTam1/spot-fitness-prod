import { NextRequest, NextResponse } from 'next/server';
import { authenticateActiveSession } from '@/lib/liveAuth';
import { authorizeTraineeAiTargetOnServer } from '@/lib/serverStore';
import {
  canSessionAccessMediaPath,
  downloadMealMediaFromStorage,
  isValidMediaObjectPath,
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
