import os from 'node:os';
import readline from 'node:readline';
import zlib from 'node:zlib';
import { Readable } from 'node:stream';
import {
  acquireScraperCheckpointLeaseSql,
  releaseScraperCheckpointLeaseSql,
  saveScraperCheckpointProgressSql,
} from '@/lib/supabase';
import { persistCatalogItemsToDb } from '@/lib/scrapers/scraperStore';
import {
  importOffDumpLines,
  OFF_DUMP_URL,
  OffDumpImportStats,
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

  const lease = opts.dryRun
    ? { acquired: true, cursorState: {} as Record<string, unknown>, cycleCount: 0, tableReady: true }
    : await acquireScraperCheckpointLeaseSql('openfoodfacts', lockOwner, Math.ceil(maxMs / 1000) + 600);
  if (!lease.acquired) {
    console.log('[off-dump] openfoodfacts is locked by another run, skipping');
    return { skippedLock: true as const };
  }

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
      onProgress: (s) => {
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
  if (!opts.dryRun) {
    await saveScraperCheckpointProgressSql({
      sourceId: 'openfoodfacts',
      lockOwner,
      cursorState: {},
      status: failure ? 'error' : completedFully ? 'completed' : 'idle',
      insertedCount: stats?.savedCount ?? 0,
      updatedCount: 0,
      skippedCount: stats?.rejectedIncomplete ?? 0,
      totalInSource: stats?.israeliProducts,
      completedFullCycle: completedFully,
      lastError: failure ? `OFF dump: ${failure}` : null,
      runnerHost,
    }).catch(() => undefined);
    await releaseScraperCheckpointLeaseSql('openfoodfacts', lockOwner).catch(() => undefined);
  }

  if (failure) console.error(`[off-dump] failed: ${failure}`);
  return { runnerHost, dryRun: Boolean(opts.dryRun), failure, stats };
}
