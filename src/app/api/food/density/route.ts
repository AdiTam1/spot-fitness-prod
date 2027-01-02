import { NextRequest, NextResponse } from 'next/server';
import { askDensity, foodDensityKey, getStoredDensity } from '@/lib/foodDensity';
import { authenticateActiveSession } from '@/lib/liveAuth';
import { consumeRoleRateLimit } from '@/lib/roleRateLimit';
import { sanitizeText, verifyCsrfOrigin } from '@/lib/serverAuth';
import { withTelemetryHandler } from '@/lib/telemetry/withApiTelemetry';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 30;

/**
 * POST /api/food/density { name } -> { status: 'ok', gramsPerMl } | { status: 'quota' | 'unavailable', message }.
 * Without an answer the client asks for the grams; it never guesses a density.
 */
export const POST = withTelemetryHandler('/api/food/density', async (request: NextRequest, ctx) => {
  if (!verifyCsrfOrigin(request)) {
    ctx.setErrorCode('CSRF_REJECTED', 'מקור בקשה לא מורשה');
    return NextResponse.json({ error: 'בקשה אינה מורשית' }, { status: 403 });
  }
  const auth = await authenticateActiveSession(request);
  if (!auth.ok) return auth.response;
  ctx.setActor(auth.session);
  const body = (await request.json().catch(() => null)) as { name?: unknown } | null;
  const key = foodDensityKey(sanitizeText(body?.name, 140));
  if (!key) return NextResponse.json({ error: 'שם המאכל חסר' }, { status: 400 });

  const stored = await getStoredDensity(key);
  if (stored !== null) return NextResponse.json({ status: 'ok', gramsPerMl: stored });
  const rl = await consumeRoleRateLimit(auth.session, 'ai_product_lookup');
  if (!rl.allowed) return NextResponse.json({ status: 'quota', message: rl.messageHe });
  const d = await askDensity(key);
  return NextResponse.json(
    d !== null ? { status: 'ok', gramsPerMl: d } : { status: 'unavailable', message: 'ה-AI לא הצליח להעריך את המשקל כרגע.' }
  );
});
