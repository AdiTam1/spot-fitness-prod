import { NextRequest, NextResponse } from 'next/server';
import { loadRecentGroundingDecisions } from '@/lib/aiTracing';
import { simulateAgreementBand, summarizeGroundingDecisions } from '@/lib/aiGroundingStats';
import { DEFAULT_GROUNDING_THRESHOLDS, getGroundingThresholds } from '@/lib/aiFoodGrounding';
import { authenticateActiveSession } from '@/lib/liveAuth';
import { sanitizeNumber } from '@/lib/serverAuth';
import { withTelemetryHandler } from '@/lib/telemetry/withApiTelemetry';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const fetchCache = 'force-no-store';

/**
 * GET /api/admin/ai-grounding-stats?traces=250[&agreeMin=0.7&agreeMax=1.4&agreeAbs=15]
 * Optional agreeMin/agreeMax/agreeAbs simulate another agreement band on the stored decisions (`simulation`).
 * Admin only. How often the catalog replaced the model's per-100 g values in recent AI meal traces, how far apart
 * they were, and which catalog rows were refused or drifted most. Reads only the grounding decisions
 * (no prompts, photos or raw answers). Read-only, no polling.
 */
export const GET = withTelemetryHandler('/api/admin/ai-grounding-stats', async (request: NextRequest, ctx) => {
  const auth = await authenticateActiveSession(request, { touchLastSeen: false });
  if (!auth.ok) return auth.response;
  if (auth.session.role !== 'admin') {
    return NextResponse.json({ error: 'גישה מותרת למנהל מערכת ראשי בלבד' }, { status: 403 });
  }
  ctx.setActor(auth.session);
  ctx.setActionName('admin_ai_grounding_stats');

  const traces = Math.round(sanitizeNumber(request.nextUrl.searchParams.get('traces'), 1, 250, 250));
  try {
    const res = await loadRecentGroundingDecisions(traces);
    const sp = request.nextUrl.searchParams;
    const wantsSim = ['agreeMin', 'agreeMax', 'agreeAbs'].some((k) => sp.get(k) !== null);
    const simulation = wantsSim
      ? simulateAgreementBand(res.perTrace, {
          agreeMin: sanitizeNumber(sp.get('agreeMin') ?? undefined, 0.3, 1, DEFAULT_GROUNDING_THRESHOLDS.agreeMin),
          agreeMax: sanitizeNumber(sp.get('agreeMax') ?? undefined, 1, 3, DEFAULT_GROUNDING_THRESHOLDS.agreeMax),
          agreeAbsKcal: sanitizeNumber(sp.get('agreeAbs') ?? undefined, 0, 60, DEFAULT_GROUNDING_THRESHOLDS.agreeAbsKcal),
        })
      : undefined;
    return NextResponse.json(
      {
        ok: true,
        setupRequired: Boolean(res.setupRequired),
        activeThresholds: getGroundingThresholds(),
        stats: summarizeGroundingDecisions(res.perTrace),
        ...(simulation ? { simulation } : {}),
      },
      { headers: { 'Cache-Control': 'no-store, max-age=0' } }
    );
  } catch {
    ctx.setErrorCode('AI_GROUNDING_STATS_FAILED', 'טעינת סטטיסטיקת grounding נכשלה');
    return NextResponse.json({ error: 'טעינת סטטיסטיקת grounding נכשלה' }, { status: 500 });
  }
});
