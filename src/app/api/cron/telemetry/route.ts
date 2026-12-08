import crypto from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import { isSupabaseConfigured, supabase } from '@/lib/supabase';
import { coachAlertBatchingEnabled, flushDueCoachAlerts } from '@/lib/coachAlertQueue';
import { withTelemetryHandler } from '@/lib/telemetry/withApiTelemetry';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const fetchCache = 'force-no-store';
export const maxDuration = 60;

/**
 * GET /api/cron/telemetry
 * משימת Cron יומית (Vercel Hobby): דוחסת את אתמול ל-telemetry_daily_rollups ומוחקת רשומות ישנות ישירות בתוך PostgreSQL (0 Egress).
 */
export const GET = withTelemetryHandler(
  '/api/cron/telemetry',
  async (request: NextRequest, ctx) => {
    ctx.setActionName('cron_telemetry');
    const secret = process.env.CRON_SECRET?.trim();
    if (!secret) {
      ctx.setErrorCode('CRON_SECRET_MISSING', 'CRON_SECRET not configured');
      return NextResponse.json(
        { error: 'CRON_SECRET not configured' },
        { status: 500 }
      );
    }

    const authHeader = request.headers.get('authorization') || '';
    const expected = `Bearer ${secret}`;
    let valid = authHeader.length === expected.length;
    if (valid) {
      try {
        valid = crypto.timingSafeEqual(
          Buffer.from(authHeader),
          Buffer.from(expected)
        );
      } catch {
        valid = false;
      }
    }
    if (!valid) {
      ctx.setErrorCode('UNAUTHORIZED', 'Unauthorized');
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    if (
      !isSupabaseConfigured ||
      !supabase ||
      !process.env.SUPABASE_SERVICE_ROLE_KEY?.trim()
    ) {
      return NextResponse.json({
        ok: true,
        skipped: true,
        reason: 'SUPABASE_SERVICE_ROLE_KEY not configured',
      });
    }

    // Backstop for the coach alert queue (the minute-by-minute caller is a Coolify task): never leave alerts waiting a day.
    if (coachAlertBatchingEnabled()) await flushDueCoachAlerts({ limit: 100 }).catch(() => undefined);

    const { data, error } = await supabase.rpc('rollup_and_prune_telemetry');
    if (error) {
      ctx.setErrorCode('RPC_ERROR', error.message);
      return NextResponse.json(
        { ok: false, error: error.message },
        { status: 500 }
      );
    }

    // AI usage events are kept 90 days (the rollup function above does not know this table).
    const cutoff = new Date(Date.now() - 90 * 24 * 3600_000).toISOString();
    const pruned = await supabase.from('ai_usage_events').delete().lt('created_at', cutoff);

    return NextResponse.json({ ok: true, result: data, aiUsagePruned: !pruned.error });
  }
);
