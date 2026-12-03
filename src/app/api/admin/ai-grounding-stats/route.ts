import { NextRequest, NextResponse } from 'next/server';
import { loadRecentGroundingDecisions } from '@/lib/aiTracing';
import { summarizeGroundingDecisions } from '@/lib/aiGroundingStats';
import { authenticateActiveSession } from '@/lib/liveAuth';
import { sanitizeNumber } from '@/lib/serverAuth';
import { withTelemetryHandler } from '@/lib/telemetry/withApiTelemetry';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const fetchCache = 'force-no-store';

/**
 * GET /api/admin/ai-grounding-stats?traces=250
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
    return NextResponse.json(
      { ok: true, setupRequired: Boolean(res.setupRequired), stats: summarizeGroundingDecisions(res.perTrace) },
      { headers: { 'Cache-Control': 'no-store, max-age=0' } }
    );
  } catch {
    ctx.setErrorCode('AI_GROUNDING_STATS_FAILED', 'טעינת סטטיסטיקת grounding נכשלה');
    return NextResponse.json({ error: 'טעינת סטטיסטיקת grounding נכשלה' }, { status: 500 });
  }
});
