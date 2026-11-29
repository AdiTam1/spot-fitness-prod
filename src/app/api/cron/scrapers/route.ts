import crypto from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import {
  runScrapersHealthCheck,
  syncCatalogStepBatch,
} from '@/lib/scrapers/scraperStore';
import { syncPendingCatalogImagesBatch } from '@/lib/catalogImageSync';
import { getSemanticSearchEnabledFast } from '@/lib/serverStore';
import { backfillFoodCatalogEmbeddingsBatch } from '@/lib/supabase';
import { withTelemetryHandler } from '@/lib/telemetry/withApiTelemetry';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const fetchCache = 'force-no-store';
export const maxDuration = 60;

function verifyCronSecret(request: NextRequest): { ok: true } | { ok: false; status: 401 | 500; error: string } {
  const secret = process.env.CRON_SECRET?.trim();
  if (!secret) {
    return { ok: false, status: 500, error: 'CRON_SECRET not configured' };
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
    return { ok: false, status: 401, error: 'Unauthorized' };
  }
  return { ok: true };
}

/**
 * GET /api/cron/scrapers
 * משימת Cron מתוזמנת יומית: מריצה בדיקת תקינות לכל הרשתות והאתרים ומרעננת את המאגר.
 */
export const GET = withTelemetryHandler(
  '/api/cron/scrapers',
  async (request: NextRequest, ctx) => {
    ctx.setActionName('cron_scrapers');
    const authRes = verifyCronSecret(request);
    if (!authRes.ok) {
      ctx.setErrorCode(authRes.status === 500 ? 'CRON_SECRET_MISSING' : 'UNAUTHORIZED', authRes.error);
      return NextResponse.json({ error: authRes.error }, { status: authRes.status });
    }

    const healthReport = await runScrapersHealthCheck('cron');
    const synced = await syncCatalogStepBatch({
      timeBudgetMs: 20_000,
      maxRequestsPerSource: 2,
      maxItemsPerSource: 45,
      runnerHost: 'vercel-cron',
    });
    const imageSyncRes = await syncPendingCatalogImagesBatch({
      limit: 15,
      concurrency: 2,
      timeBudgetMs: 12_000,
    }).catch(() => null);

    let embeddingsAdded = 0;
    let embeddingsRemaining = 0;
    const semanticOn = await getSemanticSearchEnabledFast().catch(() => false);
    if (semanticOn) {
      const embedRes = await backfillFoodCatalogEmbeddingsBatch(60).catch(() => null);
      if (embedRes?.ok) {
        embeddingsAdded = embedRes.embedded;
        embeddingsRemaining = embedRes.remainingEstimate;
      }
    }

    return NextResponse.json({
      ok: true,
      checkedAt: healthReport.lastCheckedAt,
      healthy: healthReport.totalHealthy,
      warning: healthReport.totalWarning,
      broken: healthReport.totalBroken,
      syncedTotal: synced.report.sqlCatalogStats?.totalCount || 0,
      insertedCount: synced.insertedTotal,
      updatedCount: synced.updatedTotal,
      skippedCount: synced.skippedTotal,
      expectedBlockedSources: synced.expectedBlockedSourceIds,
      imagesSynced: imageSyncRes?.synced ?? 0,
      imagesRecovered: imageSyncRes?.recovered ?? 0,
      semanticSearchEnabled: semanticOn,
      embeddingsAdded,
      embeddingsRemaining,
    });
  }
);
