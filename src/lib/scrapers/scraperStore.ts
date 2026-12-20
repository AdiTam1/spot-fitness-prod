import { applyVerifiedOverrides, getBuiltInCatalogWithOverrides } from '@/lib/catalogVerifiedIndex';
import fs from 'fs';
import path from 'path';
import { ISRAELI_FOOD_CATALOG } from '@/data/israeliFoodCatalog';
import {
  acquireScraperCheckpointLeaseSql,
  findFoodsByBarcodePrefixSql,
  findFoodsByBarcodeSql,
  getSqlFoodCatalogStats,
  loadCatalogCompareMapFromSupabase,
  loadScraperCheckpointsSql,
  loadScraperDiagnosticsFromSupabase,
  loadScraperSuiteFromSupabase,
  releaseScraperCheckpointLeaseSql,
  saveScraperCheckpointProgressSql,
  saveScraperDiagnosticsToSupabase,
  saveScraperSuiteCatalogToSupabase,
  saveScraperSuiteMetaToSupabase,
  searchFoodCatalogSql,
  upsertFoodCatalogItemsToSupabase,
} from '@/lib/supabase';
import {
  FoodCatalogItem,
  ScraperCheckHistoryEntry,
  ScraperDiagnosticsState,
  ScraperHealthResult,
  ScraperSkippedSampleEntry,
  ScraperSourceId,
  ScraperSuiteReport,
} from '@/types/nutrition';
import { barcodeManufacturerPrefix, barcodesEqual } from '@/lib/barcode';
import { flushBarcodeIdentities } from '@/lib/barcodeIdentities';
import { normalizeFoodKey, normalizeFoodSearchQuery } from './helpers';
import { planCheckpointSyncTargets } from './catalogHash';
import { classifyStepFailureReason } from './workerHealth';
import {
  SHUFERSAL_BLOCKED_MESSAGE,
  SHUFERSAL_SOURCE_ID,
  SHUFERSAL_SOURCE_NAME,
  syncShufersalCatalogPage,
} from './shufersalSync';
import {
  addIgnoredTitleRuleToDiagnostics,
  buildIgnoredTitleSet,
  buildSkippedSampleKey,
  clearSkippedSamplesFromDiagnostics,
  createEmptyScraperDiagnosticsState,
  dismissSkippedSampleFromDiagnostics,
  filterItemsAgainstIgnoredTitles,
  mergeSkippedSamplesIntoDiagnostics,
  normalizeIgnoredProductTitle,
  removeIgnoredTitleRuleFromDiagnostics,
  sanitizeDiagnosticState,
  SCRAPER_SKIPPED_REASON_LABELS,
} from './titleFilter';
import { extractRealBrandFromProduct } from '@/lib/foodBrands';
import {
  filterLiveScraperItemsSemantically,
  rewriteQueryForIsraeliRetailScrapers,
} from '@/lib/foodSemanticEngine';
import {
  fetchOpenFoodFactsIsraelItems,
  getScraperById,
  ISRAELI_SCRAPERS,
  ScraperPageSyncResult,
  syncOpenFoodFactsIsraelPage,
} from './israeliScrapers';

export const AUTO_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000; // בדיקה אוטומטית כל 6 שעות
const MEMORY_CACHE_TTL_MS = 5 * 60 * 1000;
const LIVE_QUERY_CACHE_TTL_MS = 10 * 60 * 1000;
const LIVE_QUERY_CACHE_MAX = 120;
const BARCODE_MISS_TTL_MS = 30 * 60 * 1000;
const BARCODE_MISS_MAX = 500;
const CIRCUIT_BREAKER_THRESHOLD = 3;
const CIRCUIT_BREAKER_COOLDOWN_MS = 15 * 60 * 1000;

const LOCAL_CACHE_DIR = path.join(process.cwd(), '.data');
const LOCAL_CACHE_FILE = path.join(LOCAL_CACHE_DIR, 'spot-scrapers-db.json');
const LOCAL_DIAGNOSTICS_FILE = path.join(LOCAL_CACHE_DIR, 'spot-scrapers-diagnostics.json');
const DIAGNOSTICS_CACHE_TTL_MS = 60 * 1000;

interface PersistedScraperData {
  report: ScraperSuiteReport;
  catalog: FoodCatalogItem[];
  loadedAt: number;
}

interface PersistedDiagnosticsCache {
  state: ScraperDiagnosticsState;
  loadedAt: number;
}

interface LiveQueryCacheEntry {
  items: FoodCatalogItem[];
  expiresAt: number;
}

interface CircuitState {
  failures: number;
  openUntil: number;
}

declare global {
  // eslint-disable-next-line no-var
  var __spotScraperCache: PersistedScraperData | undefined;
  // eslint-disable-next-line no-var
  var __spotScraperDiagnosticsCache: PersistedDiagnosticsCache | undefined;
  // eslint-disable-next-line no-var
  var __spotScraperCheckPromise: Promise<ScraperSuiteReport> | undefined;
  // eslint-disable-next-line no-var
  var __spotScraperSyncPromise: Promise<{ report: ScraperSuiteReport; addedCount: number; totalCount: number }> | undefined;
  // eslint-disable-next-line no-var
  var __spotLiveQueryCache: Map<string, LiveQueryCacheEntry> | undefined;
  // eslint-disable-next-line no-var
  var __spotScraperCircuit: Map<string, CircuitState> | undefined;
  // eslint-disable-next-line no-var
  var __spotBarcodeMissCache: Map<string, number> | undefined;
}

function buildInitialReport(catalog: FoodCatalogItem[]): ScraperSuiteReport {
  const counts = countBySource(catalog);
  const results: ScraperHealthResult[] = ISRAELI_SCRAPERS.map((s) => ({
    ...s.meta,
    status: 'warning',
    httpStatus: 0,
    latencyMs: 0,
    checkedAt: '',
    schemaValid: false,
    itemsExtracted: 0,
    syncedCatalogCount: counts[s.meta.id] || 0,
    needsUpdate: false,
    errorDiagnosis: 'טרם בוצעה בדיקת תקינות — הסריקה תתחיל אוטומטית',
  }));

  return {
    lastCheckedAt: null,
    lastSyncedAt: null,
    nextAutoCheckAt: null,
    trigger: 'auto',
    totalHealthy: 0,
    totalWarning: results.length,
    totalBroken: 0,
    totalScrapedCatalogItems: catalog.length,
    results,
    history: [],
  };
}

function countBySource(items: FoodCatalogItem[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const item of items) {
    const key = item.sourceSiteId || item.source || 'local';
    counts[key] = (counts[key] || 0) + 1;
  }
  return counts;
}

function readLocalCache(): { report: ScraperSuiteReport | null; catalog: FoodCatalogItem[] } {
  try {
    if (!fs.existsSync(LOCAL_CACHE_FILE)) return { report: null, catalog: [] };
    const raw = fs.readFileSync(LOCAL_CACHE_FILE, 'utf-8');
    const parsed = JSON.parse(raw) as {
      report?: ScraperSuiteReport | null;
      catalog?: FoodCatalogItem[];
    };
    return {
      report: parsed.report || null,
      catalog: Array.isArray(parsed.catalog) ? parsed.catalog : [],
    };
  } catch {
    return { report: null, catalog: [] };
  }
}

function writeLocalCache(data: { report: ScraperSuiteReport; catalog: FoodCatalogItem[] }) {
  try {
    if (!fs.existsSync(LOCAL_CACHE_DIR)) {
      fs.mkdirSync(LOCAL_CACHE_DIR, { recursive: true });
    }
    fs.writeFileSync(LOCAL_CACHE_FILE, JSON.stringify(data), 'utf-8');
  } catch {
    // בסביבת Vercel הייצור מערכת הקבצים לקריאה בלבד — מסתמכים על זיכרון + Supabase
  }
}

function readLocalDiagnosticsCache(): ScraperDiagnosticsState | null {
  try {
    if (!fs.existsSync(LOCAL_DIAGNOSTICS_FILE)) return null;
    const raw = fs.readFileSync(LOCAL_DIAGNOSTICS_FILE, 'utf-8');
    return sanitizeDiagnosticState(JSON.parse(raw));
  } catch {
    return null;
  }
}

function writeLocalDiagnosticsCache(state: ScraperDiagnosticsState) {
  try {
    if (!fs.existsSync(LOCAL_CACHE_DIR)) {
      fs.mkdirSync(LOCAL_CACHE_DIR, { recursive: true });
    }
    fs.writeFileSync(LOCAL_DIAGNOSTICS_FILE, JSON.stringify(state), 'utf-8');
  } catch {
    // בסביבת Vercel מערכת הקבצים לקריאה בלבד
  }
}

export async function getScraperDiagnosticsState(
  forceReload = false
): Promise<ScraperDiagnosticsState> {
  const cached = globalThis.__spotScraperDiagnosticsCache;
  if (!forceReload && cached && Date.now() - cached.loadedAt < DIAGNOSTICS_CACHE_TTL_MS) {
    return cached.state;
  }
  const remote = await loadScraperDiagnosticsFromSupabase();
  const state = remote
    ? sanitizeDiagnosticState(remote)
    : readLocalDiagnosticsCache() || createEmptyScraperDiagnosticsState();

  globalThis.__spotScraperDiagnosticsCache = {
    state,
    loadedAt: Date.now(),
  };
  return state;
}

async function persistDiagnosticsState(
  next: ScraperDiagnosticsState
): Promise<ScraperDiagnosticsState> {
  const clean = sanitizeDiagnosticState(next);
  globalThis.__spotScraperDiagnosticsCache = {
    state: clean,
    loadedAt: Date.now(),
  };
  writeLocalDiagnosticsCache(clean);
  await saveScraperDiagnosticsToSupabase(clean).catch(() => undefined);
  return clean;
}

async function mutateDiagnosticsState(
  mutator: (current: ScraperDiagnosticsState) => ScraperDiagnosticsState
): Promise<ScraperDiagnosticsState> {
  const current = await getScraperDiagnosticsState(true);
  return persistDiagnosticsState(mutator(current));
}

export function recordScraperSkippedDiagnostics(incoming: {
  samples?: ScraperSkippedSampleEntry[];
  reasonCounts?: Record<string, number>;
  sourceSiteId?: string;
  ignoredSkippedCount?: number;
  replaceCountsForSource?: boolean;
}): Promise<ScraperDiagnosticsState> {
  return mutateDiagnosticsState((cur) => mergeSkippedSamplesIntoDiagnostics(cur, incoming));
}

export function addIgnoredScraperTitle(input: {
  title: string;
  sourceSiteId?: string;
  reason?: string;
}): Promise<ScraperDiagnosticsState> {
  return mutateDiagnosticsState((cur) => addIgnoredTitleRuleToDiagnostics(cur, input));
}

export function removeIgnoredScraperTitle(
  normalizedTitle: string
): Promise<ScraperDiagnosticsState> {
  return mutateDiagnosticsState((cur) =>
    removeIgnoredTitleRuleFromDiagnostics(cur, normalizedTitle)
  );
}

export function dismissSkippedScraperSample(
  sampleKey: string
): Promise<ScraperDiagnosticsState> {
  return mutateDiagnosticsState((cur) => dismissSkippedSampleFromDiagnostics(cur, sampleKey));
}

export function clearSkippedScraperSamples(): Promise<ScraperDiagnosticsState> {
  return mutateDiagnosticsState((cur) => clearSkippedSamplesFromDiagnostics(cur));
}

function recomputeReportSummary(
  report: ScraperSuiteReport,
  catalog: FoodCatalogItem[]
): ScraperSuiteReport {
  const counts = countBySource(catalog);
  const byId = new Map(report.results.map((r) => [r.id, r]));

  const normalizedResults: ScraperHealthResult[] = ISRAELI_SCRAPERS.map((s) => {
    const prev = byId.get(s.meta.id);
    if (prev) {
      return {
        ...prev,
        ...s.meta,
        syncedCatalogCount: counts[s.meta.id] || 0,
      };
    }
    return {
      ...s.meta,
      status: 'warning',
      httpStatus: 0,
      latencyMs: 0,
      checkedAt: '',
      schemaValid: false,
      itemsExtracted: 0,
      syncedCatalogCount: counts[s.meta.id] || 0,
      needsUpdate: false,
    };
  });

  const totalHealthy = normalizedResults.filter((r) => r.status === 'healthy').length;
  const totalWarning = normalizedResults.filter((r) => r.status === 'warning').length;
  const totalBroken = normalizedResults.filter((r) => r.status === 'broken').length;

  return {
    ...report,
    totalHealthy,
    totalWarning,
    totalBroken,
    totalScrapedCatalogItems: catalog.length,
    results: normalizedResults,
  };
}

export async function getScraperState(forceReload = false): Promise<{
  report: ScraperSuiteReport;
  catalog: FoodCatalogItem[];
}> {
  const cached = globalThis.__spotScraperCache;
  if (!forceReload && cached && Date.now() - cached.loadedAt < MEMORY_CACHE_TTL_MS) {
    return { report: cached.report, catalog: cached.catalog };
  }

  let { report, catalog } = await loadScraperSuiteFromSupabase();
  if (!report && catalog.length === 0) {
    const local = readLocalCache();
    report = local.report;
    catalog = local.catalog;
  }

  const activeIds = new Set<string>([
    ...ISRAELI_SCRAPERS.map((s) => s.meta.id),
    'shufersal',
    'openfoodfacts',
  ]);
  catalog = catalog.filter((item) => !item.sourceSiteId || activeIds.has(item.sourceSiteId));

  const [sqlStats, checkpoints] = await Promise.all([
    getSqlFoodCatalogStats(ISRAELI_SCRAPERS.map((s) => s.meta.id)),
    loadScraperCheckpointsSql(),
  ]);
  const baseReport = recomputeReportSummary(report || buildInitialReport(catalog), catalog);
  const finalReport: ScraperSuiteReport = {
    ...baseReport,
    sqlCatalogStats: sqlStats,
    checkpoints,
  };

  globalThis.__spotScraperCache = {
    report: finalReport,
    catalog,
    loadedAt: Date.now(),
  };

  return { report: finalReport, catalog };
}

async function persistScraperState(
  report: ScraperSuiteReport,
  catalog: FoodCatalogItem[],
  opts: { saveMeta?: boolean; saveCatalog?: boolean } = { saveMeta: true, saveCatalog: true }
) {
  const normalized = recomputeReportSummary(report, catalog);
  if (report.sqlCatalogStats) {
    normalized.sqlCatalogStats = report.sqlCatalogStats;
  }
  globalThis.__spotScraperCache = {
    report: normalized,
    catalog,
    loadedAt: Date.now(),
  };
  writeLocalCache({ report: normalized, catalog });

  if (opts.saveMeta) {
    await saveScraperSuiteMetaToSupabase(normalized).catch(() => undefined);
  }
  if (opts.saveCatalog) {
    await saveScraperSuiteCatalogToSupabase(catalog).catch(() => undefined);
  }
  return normalized;
}

export function isScraperReportStale(report: ScraperSuiteReport): boolean {
  if (!report.lastCheckedAt) return true;
  if (report.results.length !== ISRAELI_SCRAPERS.length) return true;
  if (report.results.some((r) => !r.checkedAt)) return true;
  const ts = Date.parse(report.lastCheckedAt);
  if (!Number.isFinite(ts)) return true;
  return Date.now() - ts >= AUTO_CHECK_INTERVAL_MS;
}

/**
 * מריץ בדיקת תקינות אמיתית מול האתרים (בודק חילוץ ערכים ו-4 מאקרו, לא רק ping).
 */
export async function runScrapersHealthCheck(
  trigger: 'auto' | 'manual' | 'cron',
  targetScraperId?: ScraperSourceId
): Promise<ScraperSuiteReport> {
  if (!targetScraperId && globalThis.__spotScraperCheckPromise) {
    return globalThis.__spotScraperCheckPromise;
  }

  const exec = async (): Promise<ScraperSuiteReport> => {
    const { report: prevReport, catalog } = await getScraperState();
    const counts = countBySource(catalog);

    const targets = targetScraperId
      ? ISRAELI_SCRAPERS.filter((s) => s.meta.id === targetScraperId)
      : ISRAELI_SCRAPERS;

    const checkedResults = await Promise.all(
      targets.map(async (scraper) => {
        try {
          return await scraper.checkHealth(counts[scraper.meta.id] || 0);
        } catch (err) {
          return {
            ...scraper.meta,
            status: 'broken' as const,
            httpStatus: 0,
            latencyMs: 0,
            checkedAt: new Date().toISOString(),
            schemaValid: false,
            itemsExtracted: 0,
            syncedCatalogCount: counts[scraper.meta.id] || 0,
            needsUpdate: true,
            errorDiagnosis: `שגיאה פנימית בהרצת הסקרייפר: ${
              err instanceof Error ? err.message : String(err)
            }`,
          };
        }
      })
    );

    const checkedMap = new Map(checkedResults.map((r) => [r.id, r]));
    const mergedResults = prevReport.results.map((old) => checkedMap.get(old.id) || old);
    for (const r of checkedResults) {
      if (!mergedResults.some((x) => x.id === r.id)) mergedResults.push(r);
    }

    const nowIso = new Date().toISOString();
    const nextAutoIso = new Date(Date.now() + AUTO_CHECK_INTERVAL_MS).toISOString();

    const provisional = recomputeReportSummary(
      {
        ...prevReport,
        lastCheckedAt: targetScraperId ? prevReport.lastCheckedAt || nowIso : nowIso,
        nextAutoCheckAt: targetScraperId ? prevReport.nextAutoCheckAt || nextAutoIso : nextAutoIso,
        trigger: targetScraperId ? prevReport.trigger : trigger,
        results: mergedResults,
      },
      catalog
    );

    const historyEntry: ScraperCheckHistoryEntry = {
      checkedAt: nowIso,
      trigger,
      healthy: provisional.totalHealthy,
      warning: provisional.totalWarning,
      broken: provisional.totalBroken,
    };

    const nextReport: ScraperSuiteReport = {
      ...provisional,
      history: targetScraperId
        ? provisional.history
        : [historyEntry, ...(provisional.history || [])].slice(0, 15),
    };

    return persistScraperState(nextReport, catalog, { saveMeta: true, saveCatalog: false });
  };

  if (targetScraperId) {
    return exec();
  }

  const p = exec().finally(() => {
    globalThis.__spotScraperCheckPromise = undefined;
  });
  globalThis.__spotScraperCheckPromise = p;
  return p;
}

export type SyncableCatalogSourceId = ScraperSourceId | 'openfoodfacts' | 'shufersal';

/**
 * Full ordered list of checkpoint sources: Open Food Facts, the 12 scrapers, and Shufersal.
 * Shufersal is intentionally NOT part of ISRAELI_SCRAPERS (no health card / no "broken" state);
 * it runs only as a checkpoint source with a probe + fast bailout when foreign IPs are WAF-blocked.
 */
export const CHECKPOINT_SYNC_SOURCE_IDS: readonly SyncableCatalogSourceId[] = [
  'openfoodfacts',
  ...ISRAELI_SCRAPERS.map((s) => s.meta.id),
  SHUFERSAL_SOURCE_ID,
];

export interface SingleSourceCheckpointStepResult {
  sourceId: SyncableCatalogSourceId;
  skippedLock?: boolean;
  done: boolean;
  blocked?: boolean;
  /** Expected block (e.g. Shufersal vs. foreign IP): informational, retried automatically next cycle. */
  softBlocked?: boolean;
  softBlockedMessage?: string;
  extractedCount: number;
  insertedCount: number;
  updatedCount: number;
  skippedDbUnchanged: number;
  skippedPreFetch: number;
  queuedImagesCount: number;
  error?: string;
}

/**
 * מריץ פעימת סנכרון אחת עבור מקור נבחר (כולל OpenFoodFacts וכל 12 הסקרייפרים)
 * עם נעילת Lease אטומית, שכבה 1 (דילוג לפני HTTP) ושכבה 2 (upsert_food_catalog_batch אטומי).
 */
export async function syncScraperSourceCheckpointStep(opts: {
  sourceId: SyncableCatalogSourceId;
  lockOwner?: string;
  runnerHost?: string;
  maxRequests?: number;
  maxItems?: number;
  force?: boolean;
  leaseTtlSeconds?: number;
}): Promise<SingleSourceCheckpointStepResult> {
  const lockOwner =
    opts.lockOwner ||
    `${opts.runnerHost || 'vercel'}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  const lease = await acquireScraperCheckpointLeaseSql(
    opts.sourceId,
    lockOwner,
    opts.leaseTtlSeconds ?? 300
  );
  if (!lease.acquired) {
    return {
      sourceId: opts.sourceId,
      skippedLock: true,
      done: false,
      extractedCount: 0,
      insertedCount: 0,
      updatedCount: 0,
      skippedDbUnchanged: 0,
      skippedPreFetch: 0,
      queuedImagesCount: 0,
    };
  }

  let pageRes: ScraperPageSyncResult = {
    items: [],
    nextCursor: lease.cursorState,
    done: false,
    skippedPreFetch: 0,
  };
  let runError: string | undefined;

  try {
    const diag = await getScraperDiagnosticsState().catch(() => createEmptyScraperDiagnosticsState());
    const ignoredSet = buildIgnoredTitleSet(diag.ignoredTitles);
    const syncOpts = {
      maxRequests: opts.maxRequests,
      maxItems: opts.maxItems,
      force: opts.force,
      loadCompareMap: loadCatalogCompareMapFromSupabase,
      ignoredSet,
    };

    if (opts.sourceId === 'openfoodfacts') {
      pageRes = await syncOpenFoodFactsIsraelPage(lease.cursorState, syncOpts);
    } else if (opts.sourceId === SHUFERSAL_SOURCE_ID) {
      pageRes = await syncShufersalCatalogPage(lease.cursorState, syncOpts);
    } else {
      const scraper = getScraperById(opts.sourceId);
      if (!scraper) {
        return {
          sourceId: opts.sourceId,
          done: true,
          extractedCount: 0,
          insertedCount: 0,
          updatedCount: 0,
          skippedDbUnchanged: 0,
          skippedPreFetch: 0,
          queuedImagesCount: 0,
          error: 'מקור לא מוכר',
        };
      }
      if (scraper.syncCatalogPage) {
        pageRes = await scraper.syncCatalogPage(lease.cursorState, syncOpts);
      } else {
        const legacyItems = await scraper.syncCatalog();
        pageRes = {
          items: legacyItems,
          nextCursor: {},
          done: true,
          skippedPreFetch: 0,
        };
      }
    }

    const { allowed: allowedItems, skippedCount: postIgnoredCount } =
      filterItemsAgainstIgnoredTitles(pageRes.items, ignoredSet);
    const skippedIgnoredCount = (pageRes.ignoredSkippedCount || 0) + postIgnoredCount;

    // Nothing to persist (e.g. blocked / fully skipped page): don't hit the DB or report a bogus save failure.
    const dbRes =
      allowedItems.length === 0
        ? ({
            ok: true,
            tableReady: true,
            savedCount: 0,
            insertedCount: 0,
            updatedCount: 0,
            skippedUnchangedCount: 0,
            queuedImagesCount: 0,
          } as Awaited<ReturnType<typeof upsertFoodCatalogItemsToSupabase>>)
        : await upsertFoodCatalogItemsToSupabase(allowedItems);
    if (!dbRes.ok) {
      runError = dbRes.error || 'כשל בשמירה לטבלת food_catalog_items';
    }

    // Barcode + name of items skipped for unusable nutrition on this page (one batched RPC, never throws).
    await flushBarcodeIdentities();

    const mergedSamples: ScraperSkippedSampleEntry[] = [...(pageRes.skippedSamples || [])];
    const mergedCounts: Record<string, number> = { ...(pageRes.skipReasonCounts || {}) };
    // Soft (expected) blocks already carry their own clean diagnostics sample from the page sync.
    if (!pageRes.softBlocked && (pageRes.blocked || pageRes.error || runError)) {
      const reason = classifyStepFailureReason({
        blocked: pageRes.blocked,
        error: pageRes.error,
        runError,
      });
      const detail = runError || pageRes.error || 'WAF / Anti-Bot block detected';
      mergedSamples.push({
        sampleKey: buildSkippedSampleKey(opts.sourceId, reason, opts.sourceId),
        sourceSiteId: opts.sourceId,
        sourceSiteName:
          opts.sourceId === 'openfoodfacts'
            ? 'Open Food Facts ישראל'
            : opts.sourceId === SHUFERSAL_SOURCE_ID
              ? SHUFERSAL_SOURCE_NAME
              : getScraperById(opts.sourceId)?.meta.name || opts.sourceId,
        reason,
        reasonLabelHe: SCRAPER_SKIPPED_REASON_LABELS[reason],
        title: `${opts.sourceId} — ${detail.slice(0, 90)}`,
        normalizedTitle: normalizeIgnoredProductTitle(`${opts.sourceId} ${detail.slice(0, 90)}`),
        detailError: detail.slice(0, 300),
        firstSeenAt: new Date().toISOString(),
        lastSeenAt: new Date().toISOString(),
        seenCount: 1,
      });
      mergedCounts[reason] = (mergedCounts[reason] || 0) + 1;
    }

    if (
      mergedSamples.length > 0 ||
      Object.keys(mergedCounts).length > 0 ||
      skippedIgnoredCount > 0
    ) {
      void recordScraperSkippedDiagnostics({
        sourceSiteId: opts.sourceId,
        samples: mergedSamples,
        reasonCounts: mergedCounts,
        ignoredSkippedCount: skippedIgnoredCount,
      }).catch(() => {});
    }

    await saveScraperCheckpointProgressSql({
      sourceId: opts.sourceId,
      lockOwner,
      cursorState: pageRes.nextCursor || {},
      status:
        runError || pageRes.blocked || pageRes.error
          ? 'error'
          : pageRes.done
            ? 'completed'
            : 'in_progress',
      insertedCount: dbRes.insertedCount ?? 0,
      updatedCount: dbRes.updatedCount ?? dbRes.savedCount ?? 0,
      skippedCount:
        (dbRes.skippedUnchangedCount ?? 0) + (pageRes.skippedPreFetch || 0) + skippedIgnoredCount,
      totalInSource: pageRes.totalEstimatedInSource,
      completedFullCycle: pageRes.done && !runError && !pageRes.blocked && !pageRes.error,
      lastError:
        runError ||
        (pageRes.softBlocked
          ? pageRes.softBlockedMessage || SHUFERSAL_BLOCKED_MESSAGE
          : pageRes.blocked
            ? 'WAF/Anti-Bot block detected'
            : pageRes.error || null),
      runnerHost: opts.runnerHost || 'vercel',
    });

    if ((dbRes.savedCount || 0) > 0 && globalThis.__spotScraperCache) {
      globalThis.__spotScraperCache.loadedAt = 0;
    }

    return {
      sourceId: opts.sourceId,
      done: pageRes.done,
      blocked: pageRes.blocked,
      ...(pageRes.softBlocked
        ? {
            softBlocked: true,
            softBlockedMessage: pageRes.softBlockedMessage || SHUFERSAL_BLOCKED_MESSAGE,
          }
        : {}),
      extractedCount: allowedItems.length,
      insertedCount: dbRes.insertedCount ?? 0,
      updatedCount: dbRes.updatedCount ?? dbRes.savedCount ?? 0,
      skippedDbUnchanged: (dbRes.skippedUnchangedCount ?? 0) + skippedIgnoredCount,
      skippedPreFetch: pageRes.skippedPreFetch || 0,
      queuedImagesCount: dbRes.queuedImagesCount ?? 0,
      ...(runError || pageRes.error ? { error: runError || pageRes.error } : {}),
    };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    await saveScraperCheckpointProgressSql({
      sourceId: opts.sourceId,
      lockOwner,
      cursorState: lease.cursorState,
      status: 'error',
      insertedCount: 0,
      updatedCount: 0,
      skippedCount: 0,
      lastError: errMsg,
      runnerHost: opts.runnerHost || 'vercel',
    }).catch(() => {});
    return {
      sourceId: opts.sourceId,
      done: false,
      extractedCount: 0,
      insertedCount: 0,
      updatedCount: 0,
      skippedDbUnchanged: 0,
      skippedPreFetch: 0,
      queuedImagesCount: 0,
      error: errMsg,
    };
  } finally {
    await releaseScraperCheckpointLeaseSql(opts.sourceId, lockOwner);
  }
}

/**
 * מריץ סבב מדורג של כמה מקורות בתוך תקציב זמן בטוח (למשל פעימת Admin / Cron קצרה)
 * מבלי להסתמך על קאש ה-2,200 הישן.
 */
export async function syncCatalogStepBatch(opts: {
  sourceIds?: SyncableCatalogSourceId[];
  cycleCutoffIso?: string;
  skipSourceIds?: string[];
  timeBudgetMs?: number;
  maxItemsPerSource?: number;
  maxRequestsPerSource?: number;
  force?: boolean;
  runnerHost?: string;
} = {}): Promise<{
  steps: SingleSourceCheckpointStepResult[];
  insertedTotal: number;
  updatedTotal: number;
  skippedTotal: number;
  queuedImagesTotal: number;
  completedSourcesCount: number;
  totalSourcesCount: number;
  remainingSourcesCount: number;
  nextSourceId: SyncableCatalogSourceId | null;
  blockedOrErroredSourceIds: SyncableCatalogSourceId[];
  /** Expected blocks (e.g. Shufersal vs. foreign IP) — informational, retried next cycle. */
  expectedBlockedSourceIds: SyncableCatalogSourceId[];
  expectedBlockedMessages: Record<string, string>;
  allSourcesDone: boolean;
  report: ScraperSuiteReport;
}> {
  const universe =
    opts.sourceIds && opts.sourceIds.length > 0
      ? opts.sourceIds
      : [...CHECKPOINT_SYNC_SOURCE_IDS];
  const existingCheckpoints = await loadScraperCheckpointsSql();
  const initialPlan = planCheckpointSyncTargets(universe, existingCheckpoints, {
    cycleCutoffIso: opts.cycleCutoffIso,
    skipSourceIds: opts.skipSourceIds,
    force: opts.force,
  });

  const budgetMs = Math.max(5_000, opts.timeBudgetMs ?? 38_000);
  const startedAt = Date.now();
  const steps: SingleSourceCheckpointStepResult[] = [];
  const blockedOrErroredSet = new Set<SyncableCatalogSourceId>();
  const expectedBlockedSet = new Set<SyncableCatalogSourceId>();
  const expectedBlockedMessages: Record<string, string> = {};

  for (const sid of initialPlan.pendingTargets) {
    if (Date.now() - startedAt > budgetMs && steps.length > 0) break;
    const stepRes = await syncScraperSourceCheckpointStep({
      sourceId: sid,
      runnerHost: opts.runnerHost || 'vercel',
      maxItems: opts.maxItemsPerSource ?? 80,
      maxRequests: opts.maxRequestsPerSource ?? 4,
      force: opts.force,
    });
    steps.push(stepRes);
    if (stepRes.softBlocked) {
      expectedBlockedSet.add(sid);
      expectedBlockedMessages[sid] = stepRes.softBlockedMessage || SHUFERSAL_BLOCKED_MESSAGE;
    } else if (stepRes.blocked || Boolean(stepRes.error)) {
      blockedOrErroredSet.add(sid);
    }
  }

  const { report: currentReport, catalog } = await getScraperState(true);
  const updatedReport = await persistScraperState(
    {
      ...currentReport,
      lastSyncedAt: new Date().toISOString(),
    },
    catalog,
    { saveMeta: true, saveCatalog: false }
  );

  const combinedSkip = new Set<string>([
    ...(opts.skipSourceIds || []),
    ...Array.from(blockedOrErroredSet),
    ...Array.from(expectedBlockedSet),
  ]);
  const postPlan = planCheckpointSyncTargets(
    universe,
    updatedReport.checkpoints || existingCheckpoints,
    {
      cycleCutoffIso: opts.cycleCutoffIso,
      skipSourceIds: combinedSkip,
      force: opts.force,
    }
  );

  return {
    steps,
    insertedTotal: steps.reduce((s, r) => s + r.insertedCount, 0),
    updatedTotal: steps.reduce((s, r) => s + r.updatedCount, 0),
    skippedTotal: steps.reduce((s, r) => s + r.skippedDbUnchanged + r.skippedPreFetch, 0),
    queuedImagesTotal: steps.reduce((s, r) => s + r.queuedImagesCount, 0),
    completedSourcesCount: postPlan.completedSourceIds.length,
    totalSourcesCount: postPlan.totalSourcesCount,
    remainingSourcesCount: postPlan.pendingTargets.length,
    nextSourceId: (postPlan.pendingTargets[0] as SyncableCatalogSourceId) || null,
    blockedOrErroredSourceIds: Array.from(blockedOrErroredSet),
    expectedBlockedSourceIds: Array.from(expectedBlockedSet),
    expectedBlockedMessages,
    allSourcesDone: postPlan.pendingTargets.length === 0,
    report: updatedReport,
  };
}

/**
 * מסנכרן פריטי מזון מכל האתרים והסופרים הפעילים (או מאתר נבחר) ושומר ישירות ל-Postgres ללא תקרת 2,200.
 */
export async function syncScrapersCatalog(targetScraperId?: ScraperSourceId): Promise<{
  report: ScraperSuiteReport;
  addedCount: number;
  totalCount: number;
}> {
  if (!targetScraperId && globalThis.__spotScraperSyncPromise) {
    return globalThis.__spotScraperSyncPromise;
  }

  const exec = async () => {
    const batch = await syncCatalogStepBatch({
      sourceIds: targetScraperId ? [targetScraperId] : ISRAELI_SCRAPERS.map((s) => s.meta.id),
      timeBudgetMs: 42_000,
      maxRequestsPerSource: targetScraperId ? 8 : 3,
      maxItemsPerSource: targetScraperId ? 150 : 65,
      runnerHost: 'vercel-sync',
    });

    const totalCount = batch.report.sqlCatalogStats?.totalCount || 0;
    return {
      report: batch.report,
      addedCount: batch.insertedTotal + batch.updatedTotal,
      totalCount,
    };
  };

  if (targetScraperId) {
    return exec();
  }

  const p = exec().finally(() => {
    globalThis.__spotScraperSyncPromise = undefined;
  });
  globalThis.__spotScraperSyncPromise = p;
  return p;
}

/**
 * שומר מוצרים חדשים שנתגלו דרך חיפוש חי, סריקת ברקוד או ייבוא חיצוני ישירות לטבלת ה-SQL (ללא העמסת RAM).
 * מכבד את רשימת ההתעלמות לפי כותרת ("אל תשמור שוב") לפני הכנסה ל-DB.
 */
export async function persistCatalogItemsToDb(
  items: FoodCatalogItem[]
): Promise<{
  ok: boolean;
  tableReady: boolean;
  savedCount: number;
  ignoredSkippedCount?: number;
  error?: string;
}> {
  if (!items || items.length === 0) {
    return { ok: true, tableReady: true, savedCount: 0, ignoredSkippedCount: 0 };
  }
  const diag = await getScraperDiagnosticsState().catch(() => createEmptyScraperDiagnosticsState());
  const ignoredSet = buildIgnoredTitleSet(diag.ignoredTitles);
  const { allowed, skippedCount } = filterItemsAgainstIgnoredTitles(items, ignoredSet);
  if (allowed.length === 0) {
    return {
      ok: true,
      tableReady: true,
      savedCount: 0,
      ignoredSkippedCount: skippedCount,
    };
  }
  const res = await upsertFoodCatalogItemsToSupabase(allowed);
  if (res.savedCount > 0 && globalThis.__spotScraperCache) {
    // מאפס את החותמת כדי שבבדיקת הדשבורד הבאה יוצג המונה המעודכן
    globalThis.__spotScraperCache.loadedAt = 0;
  }
  return {
    ...res,
    ignoredSkippedCount: skippedCount,
  };
}

/**
 * מאחזר מוצרי מדף ישראליים עם ברקוד מ-Open Food Facts ישראל ושומר לטבלת food_catalog_items.
 */
export async function syncOpenFoodFactsToCatalog(pages = 5): Promise<{
  savedCount: number;
  extractedCount: number;
  tableReady: boolean;
  report: ScraperSuiteReport;
}> {
  const offItems = await fetchOpenFoodFactsIsraelItems(pages, 60);
  const res = await upsertFoodCatalogItemsToSupabase(offItems);
  const { report } = await getScraperState(true);
  return {
    savedCount: res.savedCount,
    extractedCount: offItems.length,
    tableReady: res.tableReady,
    report,
  };
}

function getLiveQueryCache(): Map<string, LiveQueryCacheEntry> {
  if (!globalThis.__spotLiveQueryCache) {
    globalThis.__spotLiveQueryCache = new Map();
  }
  return globalThis.__spotLiveQueryCache;
}

function getCircuitMap(): Map<string, CircuitState> {
  if (!globalThis.__spotScraperCircuit) {
    globalThis.__spotScraperCircuit = new Map();
  }
  return globalThis.__spotScraperCircuit;
}

function getBarcodeMissCache(): Map<string, number> {
  if (!globalThis.__spotBarcodeMissCache) {
    globalThis.__spotBarcodeMissCache = new Map();
  }
  return globalThis.__spotBarcodeMissCache;
}

export function isBarcodeMissCached(barcode: string): boolean {
  const clean = String(barcode || '').replace(/[^0-9]/g, '');
  if (!clean) return false;
  const cache = getBarcodeMissCache();
  const exp = cache.get(clean);
  if (!exp) return false;
  if (Date.now() > exp) {
    cache.delete(clean);
    return false;
  }
  return true;
}

export function markBarcodeMissCached(barcode: string): void {
  const clean = String(barcode || '').replace(/[^0-9]/g, '');
  if (!clean) return;
  const cache = getBarcodeMissCache();
  if (cache.size >= BARCODE_MISS_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest) cache.delete(oldest);
  }
  cache.set(clean, Date.now() + BARCODE_MISS_TTL_MS);
}

/**
 * מעדכן שמות מותג אמיתיים גם בקטלוג המטמון השמור של הסקרייפרים (JSON/Meta) עבור פריטים ישנים.
 */
export async function backfillCachedScraperBrands(): Promise<number> {
  const { report, catalog } = await getScraperState(true);
  let updated = 0;
  const nextCatalog = catalog.map((item) => {
    const resolved = extractRealBrandFromProduct({
      explicitBrand: item.brand,
      productName: item.name,
      sourceSiteId: item.sourceSiteId,
    });
    const prev = (item.brand || '').trim();
    const next = (resolved || '').trim();
    if (prev !== next) {
      updated += 1;
      return {
        ...item,
        brand: next || undefined,
      };
    }
    return item;
  });

  if (updated > 0) {
    await persistScraperState(report, nextCatalog, {
      saveMeta: false,
      saveCatalog: true,
    });
  }
  return updated;
}

/**
 * חיפוש מהיר ישיר: שאילתת SQL היברידית אחת בלי לטעון את קאש ה-BLOB המלא של הסקרייפרים.
 */
export async function searchSqlAndCachedCatalog(opts: {
  query?: string;
  sourceMode?: 'all' | 'retail' | 'moh_gov' | 'openfoodfacts';
  sourceFilter?: string;
  brand?: string;
  queryEmbeddingText?: string | null;
  semanticWeight?: number;
  limit?: number;
}): Promise<{
  items: FoodCatalogItem[];
  sqlCount: number;
  usedHybridRpc?: boolean;
  usedSemanticRrf?: boolean;
  /** The database failed (not "table missing"): the results are only the local part. */
  dbError?: boolean;
}> {
  const limit = Math.min(60, Math.max(8, opts.limit || 36));
  const shouldHitSql =
    opts.sourceFilter !== 'local' && opts.sourceFilter !== 'favorites_recent';
  const sqlRes = shouldHitSql
    ? await searchFoodCatalogSql({
        query: opts.query,
        sourceMode: opts.sourceMode,
        sourceSiteId: opts.sourceFilter && opts.sourceFilter !== 'all' ? opts.sourceFilter : undefined,
        brand: opts.brand && opts.brand !== 'all' ? opts.brand : undefined,
        queryEmbeddingText: opts.queryEmbeddingText,
        semanticWeight: opts.semanticWeight,
        limit,
      })
    : { items: [], tableReady: false, usedHybridRpc: false, usedSemanticRrf: false };

  return {
    items: await applyVerifiedOverrides(sqlRes.items),
    sqlCount: sqlRes.items.length,
    usedHybridRpc: sqlRes.usedHybridRpc,
    usedSemanticRrf: sqlRes.usedSemanticRrf,
    ...('dbError' in sqlRes && sqlRes.dbError ? { dbError: true } : {}),
  };
}

/**
 * Combined barcode lookup that returns EVERY known product with this GTIN:
 * local catalog + SQL (B-tree index on barcode) + the already-warm scraper cache
 * (never pulls the cold BLOB). Order here is not meaningful; callers sort.
 */
export async function lookupAllBarcodesUnified(barcode: string): Promise<FoodCatalogItem[]> {
  const found = new Map<string, FoodCatalogItem>();
  const add = (item: FoodCatalogItem | null | undefined) => {
    if (!item || !item.id || found.has(item.id)) return;
    if (!barcodesEqual(item.barcode, barcode)) return;
    found.set(item.id, item);
  };

  const builtIn = await getBuiltInCatalogWithOverrides();
  for (const item of builtIn) {
    if (!barcodesEqual(item.barcode, barcode)) continue;
    add({
      ...item,
      source: item.source || 'local',
      sourceSiteName: item.source === 'moh' ? 'משרד הבריאות' : 'מאגר SPOT מקומי',
    });
  }

  const sqlMatches = await findFoodsByBarcodeSql(barcode);
  (await applyVerifiedOverrides(sqlMatches.items)).forEach(add);

  const warmCatalog = globalThis.__spotScraperCache?.catalog;
  if (Array.isArray(warmCatalog) && warmCatalog.length > 0) {
    warmCatalog.forEach(add);
  }
  return Array.from(found.values());
}

/**
 * Products that probably come from the same manufacturer as `barcode` (same GS1 prefix), from the
 * local catalog + SQL + warm scraper cache. Never includes the barcode itself.
 */
export async function lookupBarcodeNeighborsUnified(barcode: string): Promise<FoodCatalogItem[]> {
  const prefix = barcodeManufacturerPrefix(barcode);
  if (!prefix) return [];
  const found = new Map<string, FoodCatalogItem>();
  const add = (item: FoodCatalogItem | null | undefined) => {
    if (!item?.id || !item.barcode || found.has(item.id)) return;
    if (barcodesEqual(item.barcode, barcode)) return;
    if (barcodeManufacturerPrefix(item.barcode) !== prefix) return;
    found.set(item.id, item);
  };
  for (const item of ISRAELI_FOOD_CATALOG) {
    add({
      ...item,
      source: item.source || 'local',
      sourceSiteName: item.source === 'moh' ? 'משרד הבריאות' : 'מאגר SPOT מקומי',
    });
  }
  (await findFoodsByBarcodePrefixSql(barcode)).forEach(add);
  const warm = globalThis.__spotScraperCache?.catalog;
  if (Array.isArray(warm)) warm.forEach(add);
  return Array.from(found.values());
}

/**
 * מחזיר את מאגר המזון המלא של האפליקציה (לשימוש Admin בלבד).
 */
export async function getMergedCatalogItems(): Promise<FoodCatalogItem[]> {
  const { catalog } = await getScraperState();
  const seenIds = new Set(ISRAELI_FOOD_CATALOG.map((i) => i.id));
  const combined: FoodCatalogItem[] = ISRAELI_FOOD_CATALOG.map((item) => ({
    ...item,
    source: item.source || 'local',
    sourceSiteName: 'מאגר SPOT מקומי',
  }));

  for (const item of catalog) {
    if (seenIds.has(item.id)) continue;
    seenIds.add(item.id);
    combined.push(item);
  }
  return combined;
}

/**
 * מריץ חיפוש חי במקביל מול אתרים תומכים, עם Query Cache (10 דק') ו-Circuit Breaker לכל ספק.
 * במצב semanticMode, משכתב שאילתות טבעיות/אנגלית למונחים קמעונאיים בעברית ומסנן רעש לא רלוונטי.
 */
export async function searchLiveScrapers(
  query: string,
  onlySourceId?: ScraperSourceId,
  maxWaitMs?: number,
  options?: { semanticMode?: boolean }
): Promise<FoodCatalogItem[]> {
  const cleanQ = query.trim();
  const normQ = normalizeFoodSearchQuery(cleanQ);
  if (normQ.length < 2) return [];

  const semanticMode = Boolean(options?.semanticMode);
  const cacheKey = `${normQ}|${onlySourceId || 'all'}|${semanticMode ? 'sem' : 'lex'}`;
  const cache = getLiveQueryCache();
  const cached = cache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.items;
  }

  const now = Date.now();
  const circuits = getCircuitMap();
  const candidates = onlySourceId
    ? ISRAELI_SCRAPERS.filter((s) => s.meta.id === onlySourceId && typeof s.searchLive === 'function')
    : ISRAELI_SCRAPERS.filter((s) => typeof s.searchLive === 'function');

  const activeScrapers = candidates.filter((scraper) => {
    const c = circuits.get(scraper.meta.id);
    return !c || now >= c.openUntil;
  });

  if (activeScrapers.length === 0) return [];

  const searchTerms = semanticMode
    ? (await rewriteQueryForIsraeliRetailScrapers(cleanQ)).slice(0, 2)
    : [cleanQ];
  const effectiveTerms = searchTerms.length > 0 ? searchTerms : [cleanQ];
  const timeoutCap = maxWaitMs ?? (onlySourceId ? 6000 : 3400);

  const runScrapersForTerm = async (term: string): Promise<FoodCatalogItem[]> => {
    const batches = await Promise.all(
      activeScrapers.map(async (scraper) => {
        const sid = scraper.meta.id;
        try {
          const items = await Promise.race([
            scraper.searchLive!(term, 6),
            new Promise<FoodCatalogItem[]>((_, reject) =>
              setTimeout(() => reject(new Error('timeout')), timeoutCap)
            ),
          ]);
          // אפס כשלים בהצלחה (גם אם חזרו 0 תוצאות תקינות)
          circuits.delete(sid);
          return Array.isArray(items) ? items : [];
        } catch {
          const prev = circuits.get(sid) || { failures: 0, openUntil: 0 };
          const failures = prev.failures + 1;
          circuits.set(sid, {
            failures,
            openUntil: failures >= CIRCUIT_BREAKER_THRESHOLD ? Date.now() + CIRCUIT_BREAKER_COOLDOWN_MS : 0,
          });
          return [] as FoodCatalogItem[];
        }
      })
    );
    return batches.flat();
  };

  const termBatches = await Promise.all(effectiveTerms.map((t) => runScrapersForTerm(t)));
  const rawFlat = termBatches.flat();

  // דה-דופליקציה בסיסית לפי id לפני סינון סמנטי
  const dedupedById = new Map<string, FoodCatalogItem>();
  for (const item of rawFlat) {
    if (item?.id && !dedupedById.has(item.id)) {
      dedupedById.set(item.id, item);
    }
  }
  const uniqueFlat = Array.from(dedupedById.values());
  const flat = semanticMode
    ? filterLiveScraperItemsSemantically(cleanQ, uniqueFlat)
    : uniqueFlat;

  if (cache.size >= LIVE_QUERY_CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest) cache.delete(oldest);
  }
  cache.set(cacheKey, { items: flat, expiresAt: Date.now() + LIVE_QUERY_CACHE_TTL_MS });
  return flat;
}

export async function testSingleScraperSearch(scraperId: ScraperSourceId, query: string) {
  const scraper = getScraperById(scraperId);
  if (!scraper) return [];
  if (scraper.searchLive) {
    return scraper.searchLive(query, 6);
  }
  const { catalog } = await getScraperState();
  const qLower = normalizeFoodKey(query);
  return catalog
    .filter((i) => i.sourceSiteId === scraperId && normalizeFoodKey(i.name).includes(qLower))
    .slice(0, 8);
}
