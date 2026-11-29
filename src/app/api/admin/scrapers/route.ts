import { isLastCatalogBatch, isLastImageBatch, parseIncludeParam, wantsReport } from '@/lib/scrapers/reportPayload';
import crypto from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import { getSessionFromRequest, sanitizeText, verifyCsrfOrigin } from '@/lib/serverAuth';
import { isValidMacroSet, roundMacros } from '@/lib/scrapers/helpers';
import {
  addIgnoredScraperTitle,
  backfillCachedScraperBrands,
  clearSkippedScraperSamples,
  dismissSkippedScraperSample,
  getScraperDiagnosticsState,
  getScraperState,
  isScraperReportStale,
  persistCatalogItemsToDb,
  recordScraperSkippedDiagnostics,
  removeIgnoredScraperTitle,
  runScrapersHealthCheck,
  SyncableCatalogSourceId,
  syncCatalogStepBatch,
  syncOpenFoodFactsToCatalog,
  syncScrapersCatalog,
  testSingleScraperSearch,
} from '@/lib/scrapers/scraperStore';
import {
  buildSkippedSampleKey,
  normalizeIgnoredProductTitle,
  SCRAPER_SKIPPED_REASON_LABELS,
} from '@/lib/scrapers/titleFilter';
import {
  disableSourceCatalogImages,
  syncPendingCatalogImagesBatch,
} from '@/lib/catalogImageSync';
import { isEmbeddingConfigured } from '@/lib/foodSemanticEngine';
import {
  getServerMetaAndCoachesState,
  invalidateSemanticSearchFlagCache,
  updateServerMetaState,
} from '@/lib/serverStore';
import {
  backfillFoodCatalogBarcodesAndUnits,
  backfillFoodCatalogEmbeddingsBatch,
  loadScraperCheckpointsSql,
} from '@/lib/supabase';
import {
  AuthSessionUser,
  FoodCatalogItem,
  ScraperSkippedSampleEntry,
  ScraperSourceId,
} from '@/types/nutrition';
import {
  buildRateLimitBlockedPayload,
  consumeRoleRateLimit,
  recordRateLimitTelemetry,
} from '@/lib/roleRateLimit';
import { withTelemetryHandler } from '@/lib/telemetry/withApiTelemetry';

function hasValidSyncSecret(request: NextRequest): boolean {
  const secret = process.env.CRON_SECRET?.trim() || '';
  if (!secret) return false;
  const authHeader = request.headers.get('authorization') || '';
  const expected = `Bearer ${secret}`;
  if (authHeader.length !== expected.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(authHeader), Buffer.from(expected));
  } catch {
    return false;
  }
}

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const fetchCache = 'force-no-store';
export const maxDuration = 60;

/**
 * GET /api/admin/scrapers
 * מוגבל למנהל ראשי בלבד (Super Admin).
 * עם autoCheck=1, בודק אוטומטית את כל הסקרייפרים כשהדוח ישן/חסר או שהתווספו מקורות,
 * ובנוסף מסנכרן אוטומטית מקורות חדשים או ריקים.
 */
export async function GET(request: NextRequest) {
  const session = getSessionFromRequest(request);
  if (!session || session.role !== 'admin') {
    return NextResponse.json(
      { error: 'גישה מותרת למנהל מערכת ראשי בלבד' },
      { status: 403 }
    );
  }

  const { searchParams } = new URL(request.url);
  const autoCheck = searchParams.get('autoCheck') === '1';
  // The dashboard only needs the report and the flags. Diagnostics (up to ~400 KB with 150 samples) are loaded by
  // the scrapers panel itself (`get_scraper_diagnostics`), so they are opt-in here: ?include=diagnostics,preview
  const include = parseIncludeParam(searchParams.get('include'));

  const [{ report: initialReport, catalog: initialCatalog }, serverState, diagnostics] =
    await Promise.all([
      getScraperState(),
      getServerMetaAndCoachesState(),
      include.has('diagnostics') ? getScraperDiagnosticsState() : Promise.resolve(null),
    ]);
  let report = initialReport;
  let catalog = initialCatalog;
  const stale = isScraperReportStale(report);
  let ranAutoCheck = false;
  let ranInitialSync = false;

  if (autoCheck && stale) {
    report = await runScrapersHealthCheck('auto');
    ranAutoCheck = true;
    const hasMissingSource = report.results.some((r) => r.syncedCatalogCount === 0);
    if (catalog.length === 0 || hasMissingSource) {
      const synced = await syncScrapersCatalog();
      report = synced.report;
      ranInitialSync = true;
      catalog = (await getScraperState()).catalog;
    }
  }

  return NextResponse.json({
    report,
    ...(include.has('diagnostics') ? { diagnostics } : {}),
    showScraperSourcesToAdmin: Boolean(serverState.showScraperSourcesToAdmin),
    semanticSearchEnabled: Boolean(serverState.semanticSearchEnabled),
    embeddingConfigured: isEmbeddingConfigured(),
    isStale: isScraperReportStale(report),
    ranAutoCheck,
    ranInitialSync,
    ...(include.has('preview')
      ? {
          previewItems: catalog.slice(0, 12).map((i) => ({
            id: i.id,
            name: i.name,
            sourceSiteId: i.sourceSiteId,
            sourceSiteName: i.sourceSiteName,
            calories: i.per100g.calories,
            protein: i.per100g.protein,
            carbs: i.per100g.carbs,
            fat: i.per100g.fat,
          })),
        }
      : {}),
  });
}

/**
 * POST /api/admin/scrapers
 * פעולות מנהל: check_all, check_one, sync_catalog, sync_one, test_search, sync_openfoodfacts, seed_items
 */
export const POST = withTelemetryHandler('/api/admin/scrapers', async (request, ctx) => {
  const secretAuthed = hasValidSyncSecret(request);
  let actorSession: AuthSessionUser | null = null;
  if (!secretAuthed) {
    if (!verifyCsrfOrigin(request)) {
      return NextResponse.json({ error: 'בקשה אינה מורשית' }, { status: 403 });
    }
    const session = getSessionFromRequest(request);
    if (!session || session.role !== 'admin') {
      return NextResponse.json(
        { error: 'גישה מותרת למנהל מערכת ראשי בלבד' },
        { status: 403 }
      );
    }
    actorSession = session;
    ctx.setActor(session);
  } else {
    ctx.setActor({ id: 'cron-secret', role: 'admin' });
  }

  try {
    const body = (await request.json()) as {
      action?: string;
      scraperId?: ScraperSourceId;
      sourceIds?: SyncableCatalogSourceId[];
      skipSourceIds?: string[];
      cycleCutoffIso?: string;
      timeBudgetMs?: number;
      query?: string;
      pages?: number;
      limit?: number;
      maxRequestsPerSource?: number;
      maxItemsPerSource?: number;
      force?: boolean;
      runnerHost?: string;
      enabled?: boolean;
      includeReport?: boolean | 'when_done';
      items?: FoodCatalogItem[];
      title?: string;
      normalizedTitle?: string;
      sampleKey?: string;
      reason?: string;
      diagnostics?: {
        samples?: ScraperSkippedSampleEntry[];
        reasonCounts?: Record<string, number>;
        sourceSiteId?: string;
        ignoredSkippedCount?: number;
        replaceCountsForSource?: boolean;
      };
    };
    ctx.setActionName(body.action);
    ctx.setPendingAudit({
      category: 'admin',
      action: `scraper_${body.action || 'unknown'}`,
      metadata: { scraperId: body.scraperId },
    });

    if (
      secretAuthed &&
      body.action !== 'seed_items' &&
      body.action !== 'sync_openfoodfacts' &&
      body.action !== 'backfill_catalog_meta' &&
      body.action !== 'backfill_embeddings' &&
      body.action !== 'sync_catalog_step' &&
      body.action !== 'backfill_images' &&
      body.action !== 'get_scraper_diagnostics' &&
      body.action !== 'report_scraper_diagnostics'
    ) {
      return NextResponse.json({ error: 'פעולה מוגבלת לממשק המנהל' }, { status: 403 });
    }

    switch (body.action) {
      case 'check_all': {
        const report = await runScrapersHealthCheck('manual');
        return NextResponse.json({ ok: true, report });
      }
      case 'check_one': {
        if (!body.scraperId) {
          return NextResponse.json({ error: 'חסר מזהה סקרייפר' }, { status: 400 });
        }
        const report = await runScrapersHealthCheck('manual', body.scraperId);
        return NextResponse.json({ ok: true, report });
      }
      case 'sync_catalog': {
        const synced = await syncScrapersCatalog();
        return NextResponse.json({
          ok: true,
          report: synced.report,
          addedCount: synced.addedCount,
          totalCount: synced.totalCount,
        });
      }
      case 'sync_one': {
        if (!body.scraperId) {
          return NextResponse.json({ error: 'חסר מזהה סקרייפר' }, { status: 400 });
        }
        const synced = await syncScrapersCatalog(body.scraperId);
        return NextResponse.json({
          ok: true,
          report: synced.report,
          addedCount: synced.addedCount,
          totalCount: synced.totalCount,
        });
      }
      case 'test_search': {
        if (!body.scraperId) {
          return NextResponse.json({ error: 'חסר מזהה סקרייפר' }, { status: 400 });
        }
        const q = sanitizeText(body.query || "קוטג'", 60) || "קוטג'";
        const items = await testSingleScraperSearch(body.scraperId, q);
        return NextResponse.json({ ok: true, query: q, items });
      }
      case 'sync_openfoodfacts': {
        const pages = Math.min(12, Math.max(1, Number(body.pages) || 5));
        const res = await syncOpenFoodFactsToCatalog(pages);
        return NextResponse.json({ ok: true, ...res });
      }
      case 'backfill_catalog_meta': {
        const [stats, updatedCachedBrands] = await Promise.all([
          backfillFoodCatalogBarcodesAndUnits(),
          backfillCachedScraperBrands(),
        ]);
        if (body.includeReport === false) {
          return NextResponse.json({ ...stats, updatedCachedBrands });
        }
        const { report } = await getScraperState(true);
        return NextResponse.json({
          ...stats,
          updatedCachedBrands,
          report,
        });
      }
      case 'set_show_scraper_sources': {
        const enabled = Boolean(body.enabled);
        await updateServerMetaState((prev) => ({
          ...prev,
          showScraperSourcesToAdmin: enabled,
        }));
        return NextResponse.json({
          ok: true,
          showScraperSourcesToAdmin: enabled,
        });
      }
      case 'set_semantic_search': {
        const enabled = Boolean(body.enabled);
        invalidateSemanticSearchFlagCache(enabled);
        await updateServerMetaState((prev) => ({
          ...prev,
          semanticSearchEnabled: enabled,
        }));
        return NextResponse.json({
          ok: true,
          semanticSearchEnabled: enabled,
        });
      }
      case 'backfill_embeddings': {
        if (!secretAuthed && actorSession) {
          const rl = await consumeRoleRateLimit(
            actorSession,
            'admin_backfill_embeddings'
          );
          if (!rl.allowed) {
            const fallback = 'חריגה ממכסת אינדוקס Embeddings';
            recordRateLimitTelemetry(ctx, rl, { fallbackMessageHe: fallback });
            const errRes = buildRateLimitBlockedPayload(rl, fallback);
            return NextResponse.json(errRes.body, {
              status: 429,
              headers: errRes.headers,
            });
          }
        }
        const batchSize = Math.min(250, Math.max(10, Number(body.pages) || 50));
        const res = await backfillFoodCatalogEmbeddingsBatch(batchSize, {
          bypassCooldown: !secretAuthed,
        });
        if (body.includeReport === false) {
          return NextResponse.json(res);
        }
        const { report } = await getScraperState(true);
        return NextResponse.json({
          ...res,
          report,
        });
      }
      case 'sync_catalog_step': {
        const res = await syncCatalogStepBatch({
          sourceIds:
            Array.isArray(body.sourceIds) && body.sourceIds.length > 0
              ? body.sourceIds
              : body.scraperId
              ? [body.scraperId]
              : undefined,
          skipSourceIds: Array.isArray(body.skipSourceIds)
            ? body.skipSourceIds
                .map((id) => sanitizeText(id, 40))
                .filter(Boolean)
                .slice(0, 20)
            : undefined,
          cycleCutoffIso:
            typeof body.cycleCutoffIso === 'string' && body.cycleCutoffIso.trim()
              ? sanitizeText(body.cycleCutoffIso, 40)
              : undefined,
          timeBudgetMs: Math.min(
            35_000,
            Math.max(10_000, Number(body.timeBudgetMs) || 26_000)
          ),
          maxRequestsPerSource: Math.min(12, Math.max(1, Number(body.maxRequestsPerSource) || 4)),
          maxItemsPerSource: Math.min(300, Math.max(20, Number(body.maxItemsPerSource) || 90)),
          force: Boolean(body.force),
          runnerHost: sanitizeText(body.runnerHost || (secretAuthed ? 'external-worker' : 'vercel-admin'), 40),
        });
        if (!wantsReport(body.includeReport, isLastCatalogBatch(res))) {
          const { report: _omitReport, ...compactRes } = res;
          return NextResponse.json({ ok: true, ...compactRes });
        }
        return NextResponse.json({ ok: true, ...res });
      }
      case 'backfill_images': {
        const limit = Math.min(60, Math.max(5, Number(body.limit) || Number(body.pages) || 25));
        const res = await syncPendingCatalogImagesBatch({
          limit,
          concurrency: 2,
          sourceSiteId: body.scraperId,
          timeBudgetMs: 42_000,
        });
        if (res.failedSamples && res.failedSamples.length > 0) {
          const nowIso = new Date().toISOString();
          await recordScraperSkippedDiagnostics({
            sourceSiteId: body.scraperId || 'r2_images',
            reasonCounts: { image_sync_failed: res.failed },
            samples: res.failedSamples.map((fs) => {
              const title = fs.name || fs.id;
              return {
                sampleKey: buildSkippedSampleKey(
                  fs.sourceSiteId || body.scraperId || 'r2_images',
                  'image_sync_failed',
                  fs.id
                ),
                sourceSiteId: fs.sourceSiteId || body.scraperId || 'r2_images',
                sourceSiteName: fs.sourceSiteId || 'סנכרון תמונות R2',
                reason: 'image_sync_failed',
                reasonLabelHe: SCRAPER_SKIPPED_REASON_LABELS.image_sync_failed,
                title,
                normalizedTitle: normalizeIgnoredProductTitle(title),
                productCode: fs.id,
                sourceImageUrl: fs.sourceImageUrl,
                detailError: fs.error,
                firstSeenAt: nowIso,
                lastSeenAt: nowIso,
                seenCount: 1,
              };
            }),
          }).catch(() => {});
        }
        if (!wantsReport(body.includeReport, isLastImageBatch(res))) {
          return NextResponse.json(res);
        }
        const { report } = await getScraperState(true);
        return NextResponse.json({ ...res, report });
      }
      case 'disable_source_images': {
        if (!body.scraperId) {
          return NextResponse.json({ error: 'חסר מזהה סקרייפר' }, { status: 400 });
        }
        const res = await disableSourceCatalogImages(body.scraperId);
        if (body.includeReport === false) {
          return NextResponse.json(res);
        }
        const { report } = await getScraperState(true);
        return NextResponse.json({ ...res, report });
      }
      case 'seed_items': {
        const incoming = Array.isArray(body.items) ? body.items.slice(0, 600) : [];
        const validItems = incoming.filter(
          (it) =>
            it &&
            typeof it.id === 'string' &&
            typeof it.name === 'string' &&
            isValidMacroSet(roundMacros(it.per100g))
        );
        const saved = await persistCatalogItemsToDb(validItems);
        if (body.includeReport === false) {
          return NextResponse.json({
            ok: saved.ok,
            tableReady: saved.tableReady,
            savedCount: saved.savedCount,
            ignoredSkippedCount: saved.ignoredSkippedCount || 0,
            error: saved.error,
          });
        }
        const { report } = await getScraperState(true);
        return NextResponse.json({
          ok: saved.ok,
          tableReady: saved.tableReady,
          savedCount: saved.savedCount,
          ignoredSkippedCount: saved.ignoredSkippedCount || 0,
          error: saved.error,
          report,
        });
      }
      case 'get_checkpoints': {
        // Tiny (a few KB) and always fresh: used by the worker-health card's refresh button / auto refresh
        // instead of re-sending the whole report (cached for 5 minutes on the server).
        return NextResponse.json({ ok: true, checkpoints: await loadScraperCheckpointsSql() });
      }
      case 'get_scraper_diagnostics': {
        const diagnostics = await getScraperDiagnosticsState(true);
        const ignoredNormalizedTitles = diagnostics.ignoredTitles.map((r) => r.normalizedTitle);
        if (body.includeReport === false) {
          // compact mode (scripts): only the block list, not up to ~400 KB of skipped-item samples
          return NextResponse.json({ ok: true, ignoredNormalizedTitles });
        }
        return NextResponse.json({
          ok: true,
          diagnostics,
          ignoredNormalizedTitles,
        });
      }
      case 'report_scraper_diagnostics': {
        const payload = body.diagnostics || {};
        const diagnostics = await recordScraperSkippedDiagnostics({
          samples: Array.isArray(payload.samples) ? payload.samples.slice(0, 150) : [],
          reasonCounts:
            payload.reasonCounts && typeof payload.reasonCounts === 'object'
              ? payload.reasonCounts
              : undefined,
          sourceSiteId:
            typeof payload.sourceSiteId === 'string'
              ? sanitizeText(payload.sourceSiteId, 40)
              : undefined,
          ignoredSkippedCount: Number(payload.ignoredSkippedCount) || 0,
          replaceCountsForSource: Boolean(payload.replaceCountsForSource),
        });
        if (body.includeReport === false) {
          return NextResponse.json({ ok: true });
        }
        return NextResponse.json({ ok: true, diagnostics });
      }
      case 'ignore_skipped_title': {
        const cleanTitle = sanitizeText(body.title || '', 200);
        if (!cleanTitle) {
          return NextResponse.json({ error: 'חסרה כותרת מוצר לחסימה' }, { status: 400 });
        }
        const diagnostics = await addIgnoredScraperTitle({
          title: cleanTitle,
          sourceSiteId: body.scraperId || undefined,
          reason: body.reason ? sanitizeText(body.reason, 120) : undefined,
        });
        return NextResponse.json({ ok: true, diagnostics });
      }
      case 'remove_ignored_title': {
        const target = sanitizeText(body.normalizedTitle || body.title || '', 200);
        if (!target) {
          return NextResponse.json({ error: 'חסרה כותרת להסרה מרשימת החסימה' }, { status: 400 });
        }
        const diagnostics = await removeIgnoredScraperTitle(target);
        return NextResponse.json({ ok: true, diagnostics });
      }
      case 'dismiss_skipped_sample': {
        const sampleKey = sanitizeText(body.sampleKey || '', 180);
        if (!sampleKey) {
          return NextResponse.json({ error: 'חסר מזהה דגימה' }, { status: 400 });
        }
        const diagnostics = await dismissSkippedScraperSample(sampleKey);
        return NextResponse.json({ ok: true, diagnostics });
      }
      case 'clear_skipped_samples': {
        const diagnostics = await clearSkippedScraperSamples();
        return NextResponse.json({ ok: true, diagnostics });
      }
      default:
        return NextResponse.json({ error: 'פעולה לא מוכרת' }, { status: 400 });
    }
  } catch (err) {
    return NextResponse.json(
      {
        error:
          err instanceof Error
            ? err.message
            : 'שגיאה בהפעלת הסקרייפרים',
      },
      { status: 500 }
    );
  }
});
