import { NextRequest, NextResponse } from 'next/server';
import { authenticateActiveSession } from '@/lib/liveAuth';
import { checkRateLimit, sanitizeText } from '@/lib/serverAuth';
import { authorizeTraineeAiTargetOnServer, getTraineeLoggedFoods } from '@/lib/serverStore';
import { buildLoggedFoodIndex, loggedFoodDeltaFromRows } from '@/lib/loggedFoodIndex';
import { withTelemetryHandler } from '@/lib/telemetry/withApiTelemetry';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const fetchCache = 'force-no-store';

/**
 * GET /api/food/logged?traineeId=<id>&since=<stamp>&delta=1
 * Every distinct food the trainee ever logged, as a compact index the client caches and searches locally.
 * - The database builds the list and keeps it per trainee (rebuilt at most every 10 minutes, only after a change);
 *   this route never reads the trainee row.
 * - since = the stamp the client holds (a hash of the list's content): same list -> { stamp, unchanged: true }.
 * - delta=1 and since = the previous version -> { stamp, base, upsert, remove }: only the foods that changed.
 *   Anything else -> the whole list.
 * - A trainee reads only their own list; a coach/admin only a trainee they may access.
 * - RPC missing / DB failure -> { items: [], unavailable: true } with 200, so the drawer search keeps working.
 */
export const GET = withTelemetryHandler('/api/food/logged', async (request: NextRequest, ctx) => {
  const auth = await authenticateActiveSession(request);
  if (!auth.ok) return auth.response;
  const session = auth.session;
  ctx.setActor(session);
  ctx.setActionName('logged_foods');

  const rl = checkRateLimit(`food-logged-read:${session.id}`, 30, 60);
  if (!rl.allowed) {
    ctx.setErrorCode('RATE_LIMITED', 'מגבלת קריאות מזונות שנרשמו');
    return NextResponse.json({ error: 'נסה שוב בעוד מספר שניות' }, { status: 429 });
  }

  const params = request.nextUrl.searchParams;
  const requested = sanitizeText(params.get('traineeId') || '', 120);
  const traineeId = session.role === 'trainee' ? session.id : requested;
  if (!traineeId) {
    return NextResponse.json({ error: 'חסר מזהה מתאמן' }, { status: 400 });
  }
  if (session.role === 'trainee' && requested && requested !== session.id) {
    ctx.setErrorCode('AUTH_OR_PERMISSION', 'מתאמן ביקש רשימה של מתאמן אחר');
    return NextResponse.json({ error: 'אין הרשאה' }, { status: 403 });
  }
  if (session.role !== 'trainee') {
    const access = await authorizeTraineeAiTargetOnServer(session, traineeId);
    if (!access.ok) {
      ctx.setErrorCode(access.reasonCode, access.error);
      return NextResponse.json({ error: access.error }, { status: access.status });
    }
  }

  const since = sanitizeText(params.get('since') || '', 64) || null;
  const result = await getTraineeLoggedFoods(traineeId, since, params.get('delta') === '1');
  const noStore = { 'Cache-Control': 'private, no-store' };
  switch (result.status) {
    case 'unchanged':
      return NextResponse.json({ stamp: result.stamp, unchanged: true }, { headers: noStore });
    case 'ok':
      return NextResponse.json(
        { stamp: result.stamp, items: buildLoggedFoodIndex(result.rows) },
        { headers: noStore }
      );
    case 'delta': {
      // only what changed since the caller's version (usually a few rows after a meal save)
      const delta = loggedFoodDeltaFromRows(result.upsert, result.removed);
      return NextResponse.json(
        { stamp: result.stamp, base: result.base, upsert: delta.upsert, remove: delta.remove },
        { headers: noStore }
      );
    }
    case 'not_found':
      return NextResponse.json({ error: 'המתאמן לא נמצא' }, { status: 404 });
    default:
      ctx.setErrorCode('LOGGED_FOODS_UNAVAILABLE', 'רשימת מזונות שנרשמו לא זמינה');
      return NextResponse.json({ items: [], unavailable: true }, { headers: noStore });
  }
});
