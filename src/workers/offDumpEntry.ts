import os from 'node:os';
import readline from 'node:readline';
import zlib from 'node:zlib';
import { Readable } from 'node:stream';
import {
  acquireScraperCheckpointLeaseSql,
  releaseScraperCheckpointLeaseSql,
  saveScraperCheckpointProgressSql,
} from '@/lib/supabase';
import {
  getScraperDiagnosticsState,
  persistCatalogItemsToDb,
  recordScraperSkippedDiagnostics,
} from '@/lib/scrapers/scraperStore';
import { buildIgnoredTitleSet, createEmptyScraperDiagnosticsState } from '@/lib/scrapers/titleFilter';
import { SkippedSampleCollector } from '@/lib/scrapers/skippedSampleBuilder';
import { flushBarcodeIdentities, setBarcodeIdentityWritesEnabled } from '@/lib/barcodeIdentities';
import { OFF_DUMP_SOURCE_ID } from '@/lib/scrapers/workerHealth';
import {
  importOffDumpLines,
  OFF_DUMP_URL,
  OffDumpImportStats,
  recordOffDumpRejection,
} from '@/lib/scrapers/offDump';

export interface OffDumpRunOptions {
  url?: string;
  batchSize?: number;
  maxMinutes?: number;
  runnerHost?: string;
  /** Parse and count only; nothing is written to the DB. */
  dryRun?: boolean;
  /** Stop after N Israeli products (smoke tests). */
  limitIsraeliProducts?: number;
}

/**
 * Weekly Open Food Facts Israel import straight from the public bulk export (no API, no rate limits).
 * Streams ~14 GB gz over HTTPS -> gunzip -> line filter; memory stays small, CPU is niced to protect the
 * co-located Supabase stack.
 */
export async function runOffDumpImport(opts: OffDumpRunOptions = {}) {
  const runnerHost = opts.runnerHost || 'hetzner-worker';
  const maxMs = Math.max(1, opts.maxMinutes ?? 150) * 60_000;
  const startedAt = Date.now();
  const lockOwner = `${runnerHost}-offdump-${process.pid}`;

  try {
    os.setPriority(19);
  } catch {
    // not permitted / unsupported platform: continue at normal priority
  }

  // Two leases: the dump's own monitoring row, and the shared 'openfoodfacts' source (blocks the API crawl).
  const ttlSeconds = Math.min(7200, Math.ceil(maxMs / 1000) + 600);
  let ownLease = opts.dryRun;
  let sharedLease = opts.dryRun;
  if (!opts.dryRun) {
    ownLease = (await acquireScraperCheckpointLeaseSql(OFF_DUMP_SOURCE_ID, lockOwner, ttlSeconds)).acquired;
    sharedLease =
      ownLease && (await acquireScraperCheckpointLeaseSql('openfoodfacts', lockOwner, ttlSeconds)).acquired;
    if (!ownLease || !sharedLease) {
      if (ownLease) await releaseScraperCheckpointLeaseSql(OFF_DUMP_SOURCE_ID, lockOwner).catch(() => undefined);
      console.log('[off-dump] locked by another run (dump or Open Food Facts sync), skipping');
      return { skippedLock: true as const };
    }
  }

  const ignored = opts.dryRun
    ? new Set<string>()
    : buildIgnoredTitleSet(
        (await getScraperDiagnosticsState().catch(() => createEmptyScraperDiagnosticsState())).ignoredTitles
      );
  // Per-reason sample cap is deliberately small: the dashboard keeps at most 30 samples per reason
  // across ALL sources, so a large OFF batch would crowd out everyone else's samples.
  const collector = new SkippedSampleCollector(ignored, { maxPerReason: 10, maxTotal: 70 });
  const pendingSaves: Array<Promise<unknown>> = [];
  // A dry run must not write anything, including barcode identities queued by the collector.
  setBarcodeIdentityWritesEnabled(!opts.dryRun);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), maxMs);
  let stats: OffDumpImportStats | undefined;
  let failure: string | undefined;

  try {
    const res = await fetch(opts.url || OFF_DUMP_URL, { signal: controller.signal });
    if (!res.ok || !res.body) throw new Error(`Open Food Facts dump HTTP ${res.status}`);
    const gunzip = zlib.createGunzip();
    const source = Readable.fromWeb(res.body as never);
    source.on('error', (e) => gunzip.destroy(e));
    const lines = readline.createInterface({
      input: source.pipe(gunzip),
      crlfDelay: Infinity,
    });

    stats = await importOffDumpLines({
      lines,
      batchSize: opts.batchSize ?? 200,
      maxIsraeliProducts: opts.limitIsraeliProducts,
      shouldStop: () => controller.signal.aborted,
      onRejected: (rec, reason) => recordOffDumpRejection(collector, rec, reason),
      onProgress: (s) => {
        if (!opts.dryRun) {
          // heartbeat: lets the admin dashboard show "running" and detect a stalled import
          pendingSaves.push(
            saveScraperCheckpointProgressSql({
              sourceId: OFF_DUMP_SOURCE_ID,
              lockOwner,
              cursorState: {},
              status: 'in_progress',
              insertedCount: s.savedCount,
              updatedCount: 0,
              skippedCount: s.rejectedIncomplete,
              totalInSource: s.israeliProducts,
              lastError: null,
              runnerHost,
            }).catch(() => undefined)
          );
        }
        console.log(
          `[off-dump] scanned=${s.scannedLines.toLocaleString()} israeli=${s.israeliProducts} mapped=${s.mappedItems} rejected=${JSON.stringify(s.rejectedReasons)} saved=${s.savedCount} elapsed=${Math.round((Date.now() - startedAt) / 60000)}m`
        );
      },
      onBatch: async (items) => {
        if (opts.dryRun) return { savedCount: 0 };
        const r = await persistCatalogItemsToDb(items);
        if (!r.ok) throw new Error(r.error || 'persist failed');
        return { savedCount: r.savedCount };
      },
    });
    lines.close();
    gunzip.destroy();
    if (controller.signal.aborted) failure = `timed out after ${Math.round(maxMs / 60000)} minutes`;
  } catch (err) {
    failure = controller.signal.aborted
      ? `timed out after ${Math.round(maxMs / 60000)} minutes`
      : err instanceof Error
        ? err.message
        : String(err);
  } finally {
    clearTimeout(timer);
  }

  const completedFully = Boolean(stats) && !failure && !stats!.stoppedEarly;
  await Promise.allSettled(pendingSaves);
  if (!opts.dryRun) await flushBarcodeIdentities();
  setBarcodeIdentityWritesEnabled(true);
  const diagFields = collector.toPageDiagFields();
  if (!opts.dryRun) {
    // Skipped-items inspector: samples for every rejection reason + exact totals (replaces the previous run's counts).
    if (stats) {
      await recordScraperSkippedDiagnostics({
        sourceSiteId: 'openfoodfacts',
        samples: diagFields.skippedSamples,
        reasonCounts: diagFields.skipReasonCounts,
        ignoredSkippedCount: diagFields.ignoredSkippedCount,
        replaceCountsForSource: true,
      }).catch(() => undefined);
    }
    const common = {
      lockOwner,
      cursorState: {},
      insertedCount: stats?.savedCount ?? 0,
      updatedCount: 0,
      skippedCount: stats?.rejectedIncomplete ?? 0,
      totalInSource: stats?.israeliProducts,
      runnerHost,
    };
    const finalStatus = failure ? ('error' as const) : completedFully ? ('completed' as const) : ('idle' as const);
    // Monitoring row (shown on the admin "worker health" card)
    await saveScraperCheckpointProgressSql({
      ...common,
      sourceId: OFF_DUMP_SOURCE_ID,
      status: finalStatus,
      completedFullCycle: completedFully,
      lastError: failure ? `OFF dump: ${failure}` : null,
    }).catch(() => undefined);
    // Shared Open Food Facts source row (so the source card is healthy after a good import)
    await saveScraperCheckpointProgressSql({
      ...common,
      sourceId: 'openfoodfacts',
      status: finalStatus,
      completedFullCycle: completedFully,
      lastError: failure ? `OFF dump: ${failure}` : null,
    }).catch(() => undefined);
    await releaseScraperCheckpointLeaseSql('openfoodfacts', lockOwner).catch(() => undefined);
    await releaseScraperCheckpointLeaseSql(OFF_DUMP_SOURCE_ID, lockOwner).catch(() => undefined);
  }

  if (failure) console.error(`[off-dump] failed: ${failure}`);
  return {
    runnerHost,
    dryRun: Boolean(opts.dryRun),
    failure,
    stats,
    diagnosticsSamples: diagFields.skippedSamples?.length ?? 0,
  };
}
