import { syncPendingCatalogImagesBatch } from '@/lib/catalogImageSync';
import { isEmbeddingConfigured } from '@/lib/foodSemanticEngine';
import { getSemanticSearchEnabledFast } from '@/lib/serverStore';
import { ISRAELI_SCRAPERS } from '@/lib/scrapers/israeliScrapers';
import {
  CHECKPOINT_SYNC_SOURCE_IDS,
  SyncableCatalogSourceId,
  syncScraperSourceCheckpointStep,
} from '@/lib/scrapers/scraperStore';
import { backfillFoodCatalogEmbeddingsBatch, getSqlFoodCatalogStats } from '@/lib/supabase';

export interface WorkerCatalogRunOptions {
  sourceIds?: SyncableCatalogSourceId[];
  maxRoundsPerSource?: number;
  maxRequestsPerStep?: number;
  maxItemsPerStep?: number;
  force?: boolean;
  skipCatalog?: boolean;
  skipImages?: boolean;
  skipEmbeddings?: boolean;
  maxImageBatches?: number;
  imageBatchLimit?: number;
  maxEmbedBatches?: number;
  runnerHost?: string;
}

export async function runWorkerCatalogCycle(opts: WorkerCatalogRunOptions = {}) {
  const runnerHost = opts.runnerHost || 'hetzner-worker';
  // When Open Food Facts is imported from the weekly bulk dump (--off-dump), skip the rate-limited API crawl.
  const skipOffApi = process.env.SPOT_SKIP_OFF_API === '1';
  const allSources: SyncableCatalogSourceId[] = CHECKPOINT_SYNC_SOURCE_IDS.filter(
    (id) => !(skipOffApi && id === 'openfoodfacts')
  );
  const targets = opts.sourceIds && opts.sourceIds.length > 0 ? opts.sourceIds : allSources;

  const catalogSummary = {
    insertedTotal: 0,
    updatedTotal: 0,
    skippedDbTotal: 0,
    skippedPreFetchTotal: 0,
    queuedImagesTotal: 0,
    blockedSources: [] as string[],
    /** Expected blocks (Shufersal vs. foreign IP): the cycle continues; retried next cycle. */
    expectedBlockedSources: [] as string[],
    completedSources: [] as string[],
  };

  if (!opts.skipCatalog) {
    const maxRounds = Math.min(80, Math.max(1, opts.maxRoundsPerSource ?? 35));
    for (const sourceId of targets) {
      let rounds = 0;
      while (rounds < maxRounds) {
        rounds++;
        const step = await syncScraperSourceCheckpointStep({
          sourceId,
          runnerHost,
          maxRequests: opts.maxRequestsPerStep ?? 6,
          maxItems: opts.maxItemsPerStep ?? 120,
          force: opts.force,
          leaseTtlSeconds: 600,
        });

        if (step.skippedLock) {
          console.log(`[catalog-worker] ${sourceId} locked by another worker, skipping`);
          break;
        }

        catalogSummary.insertedTotal += step.insertedCount;
        catalogSummary.updatedTotal += step.updatedCount;
        catalogSummary.skippedDbTotal += step.skippedDbUnchanged;
        catalogSummary.skippedPreFetchTotal += step.skippedPreFetch;
        catalogSummary.queuedImagesTotal += step.queuedImagesCount;

        console.log(
          `[catalog-worker] ${sourceId} round=${rounds} extracted=${step.extractedCount} +ins=${step.insertedCount} upd=${step.updatedCount} skipDb=${step.skippedDbUnchanged} skipPre=${step.skippedPreFetch} done=${step.done}`
        );

        if (step.softBlocked) {
          catalogSummary.expectedBlockedSources.push(sourceId);
          console.log(
            `[catalog-worker] ${sourceId} expected block: ${step.softBlockedMessage || 'foreign-IP WAF'} — continuing with next source`
          );
          break;
        }
        if (step.blocked) {
          catalogSummary.blockedSources.push(sourceId);
          break;
        }
        if (step.done || step.error) {
          if (step.done) catalogSummary.completedSources.push(sourceId);
          if (step.error) console.error(`[catalog-worker] ${sourceId} error: ${step.error}`);
          break;
        }
      }
    }
  }

  const imageSummary = {
    syncedTotal: 0,
    recoveredTotal: 0,
    failedTotal: 0,
    remainingPending: 0,
  };

  if (!opts.skipImages) {
    const maxImgBatches = Math.min(500, Math.max(1, opts.maxImageBatches ?? 80));
    const imgBatchLimit = Math.min(60, Math.max(10, opts.imageBatchLimit ?? 40));

    for (let b = 1; b <= maxImgBatches; b++) {
      const res = await syncPendingCatalogImagesBatch({
        limit: imgBatchLimit,
        concurrency: 2,
        timeBudgetMs: 90_000,
      });
      if (!res.r2Configured) {
        console.log('[catalog-worker] Cloudflare R2 catalog keys not configured; skipping images.');
        break;
      }
      imageSummary.syncedTotal += res.synced;
      imageSummary.recoveredTotal += res.recovered;
      imageSummary.failedTotal += res.failed;
      imageSummary.remainingPending = res.remainingPending ?? 0;

      console.log(
        `[catalog-worker] images batch=${b} synced=${res.synced} recovered=${res.recovered} failed=${res.failed} remaining=${imageSummary.remainingPending}`
      );

      if (!res.ok || res.processed === 0 || imageSummary.remainingPending === 0) {
        break;
      }
    }
  }

  let embeddedAdded = 0;
  if (!opts.skipEmbeddings && isEmbeddingConfigured()) {
    const semanticEnabled = await getSemanticSearchEnabledFast().catch(() => false);
    if (semanticEnabled) {
      const maxEmbed = Math.min(40, Math.max(1, opts.maxEmbedBatches ?? 10));
      for (let e = 1; e <= maxEmbed; e++) {
        const res = await backfillFoodCatalogEmbeddingsBatch(50, { bypassCooldown: true });
        embeddedAdded += res.embedded;
        if (!res.ok || res.rateLimited || res.remainingEstimate === 0 || res.embedded === 0) {
          break;
        }
      }
    }
  }

  const finalStats = await getSqlFoodCatalogStats(ISRAELI_SCRAPERS.map((s) => s.meta.id));
  return {
    runnerHost,
    catalogSummary,
    imageSummary,
    embeddedAdded,
    finalStats,
  };
}
