import { NextRequest, NextResponse } from 'next/server';
import { normalizeBarcodeInput } from '@/lib/barcode';
import { lookupLiveBarcodeMatches } from '@/lib/barcodeLookup';
import {
  findExactBarcodeMatchesDb,
  mergeExactMatches,
  persistLiveBarcodeMatches,
  stripInlineImages,
} from '@/lib/barcodeSearchServer';
import { authenticateActiveSession } from '@/lib/liveAuth';
import { checkRateLimit } from '@/lib/serverAuth';
import { withTelemetryHandler } from '@/lib/telemetry/withApiTelemetry';

export const runtime = 'nodejs';

/**
 * DEPRECATED: the app now looks barcodes up through `/api/food/search?q=<barcode>`
 * (all matches + similar products). This route stays for one release so that stale PWA
 * caches and old Capacitor shells keep working. It returns the best single match.
 * Remove once telemetry shows no calls to '/api/food/barcode'.
 */
export const GET = withTelemetryHandler('/api/food/barcode', async (request: NextRequest, ctx) => {
  const auth = await authenticateActiveSession(request);
  if (!auth.ok) {
    return auth.response;
  }
  const session = auth.session;
  ctx.setActor(session);
  ctx.setActionName('barcode_lookup');

  const rl = checkRateLimit(`food-barcode:${session.id}`, 20, 60);
  if (!rl.allowed) {
    ctx.setErrorCode('RATE_LIMITED', 'חריגה ממגבלת סריקות ברקוד');
    return NextResponse.json(
      { error: 'בוצעו יותר מדי סריקות ברקוד בזמן קצר. המתן כדקה ונסה שוב.' },
      { status: 429 }
    );
  }

  const { searchParams } = new URL(request.url);
  const code = normalizeBarcodeInput(searchParams.get('code') || '');
  if (!code) {
    ctx.setErrorCode('INVALID_BARCODE', 'פורמט ברקוד שגוי');
    return NextResponse.json({ error: 'קוד ברקוד לא תקין (מספרים בלבד)' }, { status: 400 });
  }

  const exactDb = await findExactBarcodeMatchesDb(session, code);
  let exact = exactDb;
  if (exact.length === 0) {
    const live = await lookupLiveBarcodeMatches(code);
    persistLiveBarcodeMatches(live.items);
    exact = mergeExactMatches(code, exactDb, live.items);
  }

  // Old clients cannot show an item with unusable macros as a successful scan.
  const best = exact.find((i) => !i.incomplete) || null;
  if (!best) {
    ctx.setErrorCode('BARCODE_NOT_FOUND', 'ברקוד לא נמצא במאגרים');
    return NextResponse.json(
      { error: 'הברקוד לא נמצא במאגר. ניתן להזין בטקסט חופשי או לבחור מהקטלוג.' },
      { status: 404 }
    );
  }
  return NextResponse.json({ item: stripInlineImages([best])[0], source: best.source || 'local' });
});
