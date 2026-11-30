import { NextRequest, NextResponse } from 'next/server';
import { loadAiUsageStats, loadRecentAiEvents, summarizeAiUsage } from '@/lib/aiUsageLog';
import { authenticateActiveSession } from '@/lib/liveAuth';
import { sanitizeNumber } from '@/lib/serverAuth';
import { withTelemetryHandler } from '@/lib/telemetry/withApiTelemetry';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const fetchCache = 'force-no-store';

/**
 * GET /api/admin/ai-usage?hours=168
 * Super-admin only: calls, tokens, web-search queries and ESTIMATED cost of every AI call, by module,
 * model, day and user. Costs are estimates (see src/lib/aiPricing.ts), before free allowances.
 */
export const GET = withTelemetryHandler('/api/admin/ai-usage', async (request: NextRequest, ctx) => {
  const auth = await authenticateActiveSession(request, { touchLastSeen: false });
  if (!auth.ok) return auth.response;
  if (auth.session.role !== 'admin') {
    return NextResponse.json({ error: 'גישה מותרת למנהל מערכת ראשי בלבד' }, { status: 403 });
  }
  ctx.setActor(auth.session);
  ctx.setActionName('admin_ai_usage');

  const hours = Math.round(sanitizeNumber(request.nextUrl.searchParams.get('hours'), 1, 2160, 168));
  try {
    const moduleFilter = (request.nextUrl.searchParams.get('module') || '').replace(/[^a-z0-9_]/gi, '').slice(0, 40) || undefined;
    const recentLimit = Math.round(sanitizeNumber(request.nextUrl.searchParams.get('recent'), 0, 200, 60));
    const [stats, recent] = await Promise.all([
      loadAiUsageStats(hours),
      recentLimit > 0 ? loadRecentAiEvents(recentLimit, moduleFilter) : Promise.resolve([]),
    ]);
    return NextResponse.json(
      {
        ok: true,
        setupRequired: stats.source === 'setup_required',
        summary: summarizeAiUsage(stats, hours),
        recent,
      },
      { headers: { 'Cache-Control': 'no-store, max-age=0' } }
    );
  } catch {
    ctx.setErrorCode('AI_USAGE_FAILED', 'טעינת נתוני שימוש ב-AI נכשלה');
    return NextResponse.json({ error: 'טעינת נתוני שימוש ב-AI נכשלה' }, { status: 500 });
  }
});
