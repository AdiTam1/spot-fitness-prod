import crypto from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import { coachAlertBatchingEnabled, flushDueCoachAlerts } from '@/lib/coachAlertQueue';
import { withTelemetryHandler } from '@/lib/telemetry/withApiTelemetry';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const fetchCache = 'force-no-store';
export const maxDuration = 60;

/**
 * GET /api/cron/coach-alerts
 * Sends the coach alerts whose wait (3 min app / 5 min agent) is over, one merged push per trainee.
 * Vercel Hobby cron is daily only, so call this about once a minute from a Coolify scheduled task
 * (docs/HETZNER_WORKER_COOLIFY.md) with `Authorization: Bearer $CRON_SECRET`. Does nothing unless COACH_ALERT_BATCHING=true.
 */
export const GET = withTelemetryHandler(
  '/api/cron/coach-alerts',
  async (request: NextRequest, ctx) => {
    ctx.setActionName('cron_coach_alerts');
    const secret = process.env.CRON_SECRET?.trim();
    if (!secret) {
      ctx.setErrorCode('CRON_SECRET_MISSING', 'CRON_SECRET not configured');
      return NextResponse.json({ error: 'CRON_SECRET not configured' }, { status: 500 });
    }
    const authHeader = request.headers.get('authorization') || '';
    const expected = `Bearer ${secret}`;
    let valid = authHeader.length === expected.length;
    if (valid) {
      try {
        valid = crypto.timingSafeEqual(Buffer.from(authHeader), Buffer.from(expected));
      } catch {
        valid = false;
      }
    }
    if (!valid) {
      ctx.setErrorCode('UNAUTHORIZED', 'Unauthorized');
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    if (!coachAlertBatchingEnabled()) return NextResponse.json({ ok: true, skipped: true, reason: 'COACH_ALERT_BATCHING is not enabled' });
    try {
      const res = await flushDueCoachAlerts({ limit: 100 });
      return NextResponse.json({ ok: true, ...res });
    } catch (e) {
      ctx.setErrorCode('FLUSH_ERROR', e instanceof Error ? e.message : 'flush failed');
      return NextResponse.json({ ok: false, error: 'flush failed' }, { status: 500 });
    }
  }
);
