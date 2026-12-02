import { NextRequest, NextResponse } from 'next/server';
import { authenticateActiveSession } from '@/lib/liveAuth';
import { checkRateLimit, sanitizeText } from '@/lib/serverAuth';
import { canCoachAccessTrainee, getSingleTraineeOutcomeFromServer } from '@/lib/serverStore';
import { getTodayIso } from '@/data/israeliFoodCatalog';
import { addDaysIso } from '@/lib/dateUtils';
import { buildStepsHistory, clampHistoryDays } from '@/lib/stepsHistory';
import { withTelemetryHandler } from '@/lib/telemetry/withApiTelemetry';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const fetchCache = 'force-no-store';

/**
 * Compact steps + walk/run history for the steps chart (read-only, no CSRF needed for GET).
 *
 * FOT: positional tuples for the days that have data only (~2-7 KB for 92 days), instead of the
 * `fullHistory=1` payload (every meal and photo ref). The client calls it only when the chart
 * needs days older than its local 14-day window, and caches the answer in memory (not HTTP).
 *
 * Trainee: always their own data (`traineeId` other than their own -> 403).
 * Coach: `traineeId` required and checked with canCoachAccessTrainee. Admin: any trainee.
 */
export const GET = withTelemetryHandler('/api/steps/history', async (request: NextRequest, ctx) => {
  const auth = await authenticateActiveSession(request, { touchLastSeen: false });
  if (!auth.ok) {
    ctx.setErrorCode(auth.code, auth.message);
    return auth.response;
  }
  const session = auth.session;
  ctx.setActor(session);
  ctx.setActionName('steps_history');
  // Per-user data on a URL that is identical for everyone: never let a browser/CDN cache serve it to someone else.
  const noStore = { 'Cache-Control': 'no-store, max-age=0' };

  const rl = checkRateLimit(`steps-history:${session.id}`, 30, 60);
  if (!rl.allowed) {
    return NextResponse.json(
      { error: `יותר מדי בקשות. נסו שוב בעוד ${rl.resetInSec} שניות.` },
      { status: 429, headers: { ...noStore, 'Retry-After': String(rl.resetInSec) } }
    );
  }

  const sp = request.nextUrl.searchParams;
  const requestedId = sanitizeText(sp.get('traineeId') || '', 80);
  let traineeId = session.id;
  if (session.role === 'trainee') {
    if (requestedId && requestedId !== session.id) {
      return NextResponse.json({ error: 'אין הרשאה למתאמן זה' }, { status: 403, headers: noStore });
    }
  } else {
    if (!requestedId) {
      return NextResponse.json({ error: 'חסר מזהה מתאמן' }, { status: 400, headers: noStore });
    }
    traineeId = requestedId;
  }

  const days = clampHistoryDays(sp.get('days'));

  const outcome = await getSingleTraineeOutcomeFromServer(traineeId);
  if (outcome.dbUnavailable) {
    return NextResponse.json({ error: 'מסד הנתונים אינו זמין כרגע, נסו שוב' }, { status: 503, headers: noStore });
  }
  const trainee = outcome.trainee;
  if (!trainee) {
    // A coach must not be able to tell "does not exist" from "not yours".
    return session.role === 'admin'
      ? NextResponse.json({ error: 'מתאמן לא נמצא' }, { status: 404, headers: noStore })
      : NextResponse.json({ error: 'אין הרשאה למתאמן זה' }, { status: 403, headers: noStore });
  }
  if (session.role === 'coach' && !canCoachAccessTrainee(session, trainee)) {
    return NextResponse.json({ error: 'אין הרשאה למתאמן זה' }, { status: 403, headers: noStore });
  }

  const to = getTodayIso();
  const from = addDaysIso(to, -(days - 1));
  return NextResponse.json({ from, to, days: buildStepsHistory(trainee.logs, from, to) }, { headers: noStore });
});
