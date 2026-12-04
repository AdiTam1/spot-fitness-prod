'use client';

import React, { useEffect, useRef, useState } from 'react';
import { Switch } from '@mantine/core';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Clock,
  Database,
  ExternalLink,
  Globe,
  Image as ImageIcon,
  Loader2,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldOff,
  Wrench,
} from 'lucide-react';
import {
  FoodCatalogItem,
  ScraperCheckpointSummary,
  ScraperDiagnosticsState,
  ScraperHealthResult,
  ScraperSourceId,
  ScraperSuiteReport,
} from '@/types/nutrition';
import { AdminScraperDiagnosticsCard } from './AdminScraperDiagnosticsCard';
import { AdminCatalogReviewCard } from './AdminCatalogReviewCard';
import { AdminCatalogMergesCard } from './AdminCatalogMergesCard';
import { AdminWorkerHealthCard } from './AdminWorkerHealthCard';
import { evaluateWorkerHealth } from '@/lib/scrapers/workerHealth';
import { buildVercelRunWarning, VercelRunKind } from '@/lib/scrapers/vercelSyncWarning';

interface AdminScrapersPanelProps {
  report: ScraperSuiteReport | null;
  loading: boolean;
  showScraperSourcesToAdmin?: boolean;
  onShowScraperSourcesChange?: (next: boolean) => void;
  semanticSearchEnabled?: boolean;
  onSemanticSearchChange?: (next: boolean) => void;
  embeddingConfigured?: boolean;
  onReportUpdate: (next: ScraperSuiteReport) => void;
  onNotify: (msg: string, isError?: boolean) => void;
}

function formatHeDateTime(iso: string | null | undefined): string {
  if (!iso) return 'טרם בוצע';
  try {
    return new Date(iso).toLocaleString('he-IL', {
      day: '2-digit',
      month: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return iso;
  }
}

export function AdminScrapersPanel({
  report,
  loading,
  showScraperSourcesToAdmin = false,
  onShowScraperSourcesChange,
  semanticSearchEnabled = false,
  onSemanticSearchChange,
  embeddingConfigured = true,
  onReportUpdate,
  onNotify,
}: AdminScrapersPanelProps) {
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [testOpenId, setTestOpenId] = useState<ScraperSourceId | null>(null);
  const [testQuery, setTestQuery] = useState<string>("קוטג'");
  const [testResults, setTestResults] = useState<Record<string, FoodCatalogItem[]>>({});
  const [testingId, setTestingId] = useState<ScraperSourceId | null>(null);
  const [embedProgress, setEmbedProgress] = useState<{
    batchNum: number;
    addedTotal: number;
    embeddedCount: number;
    totalCount: number;
    remaining: number;
    waitSecondsLeft?: number;
    statusNote?: string;
  } | null>(null);
  const [lastEmbedError, setLastEmbedError] = useState<string | null>(null);
  const embedCancelRef = useRef(false);
  const [imageSyncProgress, setImageSyncProgress] = useState<{
    batchNum: number;
    syncedTotal: number;
    recoveredTotal: number;
    failedTotal: number;
    remainingPending: number;
  } | null>(null);
  const imageCancelRef = useRef(false);
  const [catalogSyncProgress, setCatalogSyncProgress] = useState<{
    batchNum: number;
    completedSources: number;
    totalSources: number;
    currentSourceName: string;
    insertedTotal: number;
    updatedTotal: number;
    skippedTotal: number;
    queuedImagesTotal: number;
    blockedNames: string[];
  } | null>(null);
  const catalogCancelRef = useRef(false);
  const [lastMetaBackfillSummary, setLastMetaBackfillSummary] = useState<{
    scanned: number;
    completedAll: boolean;
    updatedTotal: number;
    withBrandCount: number;
    withBarcodeCount: number;
    withPackageUnitCount: number;
  } | null>(null);
  // Fresh checkpoints fetched by the health card's refresh (overrides report.checkpoints until the report changes)
  const [liveCheckpoints, setLiveCheckpoints] = useState<ScraperCheckpointSummary[] | null>(null);
  const [diagnostics, setDiagnostics] = useState<ScraperDiagnosticsState | null>(null);
  const [diagnosticsLoading, setDiagnosticsLoading] = useState(false);

  const loadDiagnostics = async () => {
    setDiagnosticsLoading(true);
    try {
      const res = await fetch('/api/admin/scrapers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'get_scraper_diagnostics' }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data?.diagnostics) {
        setDiagnostics(data.diagnostics as ScraperDiagnosticsState);
      }
    } catch {
      // ignore transient load failure
    } finally {
      setDiagnosticsLoading(false);
    }
  };

  const refreshCheckpoints = async () => {
    try {
      const data = await callScraperApi({ action: 'get_checkpoints' });
      if (Array.isArray(data?.checkpoints)) setLiveCheckpoints(data.checkpoints as ScraperCheckpointSummary[]);
    } catch {
      // transient failure: keep showing the previous data
    }
  };

  // Heavy syncs started here run inside a Vercel function. While the nightly Hetzner worker is healthy and does the
  // same job, ask first (no prompt when the worker is not set up or stale).
  const confirmVercelRun = (kind: VercelRunKind): boolean => {
    const ids = ['openfoodfacts', ...(report?.results || []).map((r) => r.id), 'shufersal'];
    const health = evaluateWorkerHealth(liveCheckpoints ?? report?.checkpoints ?? [], ids);
    const msg = buildVercelRunWarning(health, kind);
    if (!msg || typeof window === 'undefined') return true;
    return window.confirm(msg);
  };

  useEffect(() => {
    // a new full report is always at least as fresh as the last checkpoints poll
    setLiveCheckpoints(null);
  }, [report]);

  useEffect(() => {
    void loadDiagnostics();
    return () => {
      embedCancelRef.current = true;
      imageCancelRef.current = true;
      catalogCancelRef.current = true;
    };
  }, []);

  const callScraperApi = async (
    payload: Record<string, unknown>,
    options?: { allowRateLimitPayload?: boolean }
  ) => {
    const res = await fetch('/api/admin/scrapers', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 429 && options?.allowRateLimitPayload) {
      const headerRetry = Number(res.headers.get('retry-after') || 0);
      return {
        ...data,
        ok: false,
        rateLimited: true,
        errorStatus: 429,
        retryAfterSec: Number(data?.retryAfterSec) || headerRetry || 22,
      };
    }
    if (!res.ok) {
      throw new Error(data.error || 'שגיאה בפעולת הסקרייפרים');
    }
    return data;
  };

  const handleCheckAll = async () => {
    setBusyAction('check_all');
    try {
      const data = await callScraperApi({ action: 'check_all' });
      onReportUpdate(data.report);
      const r: ScraperSuiteReport = data.report;
      const totalSites = r.results.length;
      if (r.totalBroken > 0) {
        onNotify(
          `בדיקה הושלמה: ${r.totalHealthy}/${totalSites} תקינים, אך ${r.totalBroken} אתרים נשברו ודורשים עדכון!`,
          true
        );
      } else {
        onNotify(`בדיקה אוטומטית הצליחה: כל ${r.totalHealthy}/${totalSites} האתרים עובדים ומחלצים מאקרו מלא!`);
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'בדיקת הסקרייפרים נכשלה', true);
    } finally {
      setBusyAction(null);
    }
  };

  const handleSyncAll = async () => {
    if (!confirmVercelRun('catalog')) return;
    setBusyAction('sync_catalog');
    try {
      const data = await callScraperApi({ action: 'sync_catalog' });
      onReportUpdate(data.report);
      onNotify(
        `סנכרון הושלם! ${Number(data.totalCount || 0).toLocaleString('he-IL')} מוצרים זמינים כעת במאגר האפליקציה (${Number(data.addedCount || 0)} חדשים נוספו).`
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'סנכרון המאגר נכשל', true);
    } finally {
      setBusyAction(null);
    }
  };

  const handleCheckOne = async (scraperId: ScraperSourceId) => {
    setBusyAction(`check:${scraperId}`);
    try {
      const data = await callScraperApi({ action: 'check_one', scraperId });
      onReportUpdate(data.report);
      const target = (data.report as ScraperSuiteReport).results.find((x) => x.id === scraperId);
      if (target?.status === 'broken') {
        onNotify(`${target.name} נכשל בבדיקה: ${target.errorDiagnosis || 'דורש עדכון'}`, true);
      } else {
        onNotify(`${target?.name || scraperId} תקין ומחלץ 4 ערכי מאקרו בהצלחה (${target?.latencyMs}ms)`);
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'הבדיקה נכשלה', true);
    } finally {
      setBusyAction(null);
    }
  };

  const handleSyncOne = async (scraperId: ScraperSourceId) => {
    if (!confirmVercelRun('source')) return;
    setBusyAction(`sync:${scraperId}`);
    try {
      const data = await callScraperApi({ action: 'sync_one', scraperId });
      onReportUpdate(data.report);
      onNotify(`אתר ${scraperId} סונכרן בהצלחה למאגר (${data.totalCount} פריטים במאגר המשולב).`);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'הסנכרון נכשל', true);
    } finally {
      setBusyAction(null);
    }
  };

  const handleSyncOpenFoodFacts = async () => {
    if (!confirmVercelRun('openfoodfacts')) return;
    setBusyAction('sync_off');
    try {
      const data = await callScraperApi({ action: 'sync_openfoodfacts', pages: 10 });
      onReportUpdate(data.report);
      if (!data.tableReady) {
        onNotify(
          'טבלת food_catalog_items טרם נוצרה ב-Supabase — יש להריץ את supabase/schema.sql ב-SQL Editor.',
          true
        );
      } else {
        onNotify(
          `סונכרנו ${Number(data.savedCount || 0)} מוצרי סופרים וברקוד מ-Open Food Facts ישראל ישירות לטבלת ה-DB!`
        );
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'ייבוא Open Food Facts נכשל', true);
    } finally {
      setBusyAction(null);
    }
  };

  const handleBackfillCatalogMeta = async () => {
    setBusyAction('backfill_meta');
    try {
      const data = await callScraperApi({ action: 'backfill_catalog_meta' });
      const totalBrandUpdates =
        Number(data.updatedBrands || 0) + Number(data.updatedCachedBrands || 0);
      const updatedBarcodes = Number(data.updatedBarcodes || 0);
      const updatedUnits = Number(data.updatedUnits || 0);
      const updatedTotal = totalBrandUpdates + updatedBarcodes + updatedUnits;

      if (data.report) {
        const prevStats = data.report.sqlCatalogStats || {
          available: true,
          totalCount: Number(data.scanned || 0),
          bySource: {},
        };
        onReportUpdate({
          ...data.report,
          sqlCatalogStats: {
            ...prevStats,
            withBrandCount:
              typeof data.withBrandCount === 'number'
                ? data.withBrandCount
                : prevStats.withBrandCount,
            withBarcodeCount:
              typeof data.withBarcodeCount === 'number'
                ? data.withBarcodeCount
                : prevStats.withBarcodeCount,
            withPackageUnitCount:
              typeof data.withPackageUnitCount === 'number'
                ? data.withPackageUnitCount
                : prevStats.withPackageUnitCount,
          },
        });
      }
      if (data.ok) {
        setLastMetaBackfillSummary({
          scanned: Number(data.scanned || 0),
          completedAll: Boolean(data.completedAll),
          updatedTotal,
          withBrandCount: Number(data.withBrandCount || 0),
          withBarcodeCount: Number(data.withBarcodeCount || 0),
          withPackageUnitCount: Number(data.withPackageUnitCount || 0),
        });
        if (updatedTotal === 0 && data.completedAll) {
          onNotify(
            `הכול כבר מעודכן! נסרקו כל ${Number(data.scanned || 0).toLocaleString(
              'he-IL'
            )} השורות — עם מותג: ${Number(data.withBrandCount || 0).toLocaleString(
              'he-IL'
            )} · עם ברקוד: ${Number(data.withBarcodeCount || 0).toLocaleString(
              'he-IL'
            )} · עם מידות אריזה: ${Number(
              data.withPackageUnitCount || 0
            ).toLocaleString('he-IL')}.`
          );
        } else {
          onNotify(
            `נסרקו ${Number(data.scanned || 0).toLocaleString('he-IL')} שורות${
              data.completedAll ? ' (כל הטבלה)' : ' (נעצר בתקרת הסבב)'
            }: עודכנו ${totalBrandUpdates} מותגים, ${updatedBarcodes} ברקודים ו-${updatedUnits} מידות אריזה.`
          );
        }
      } else {
        onNotify(data.error || 'עדכון המאגר נכשל', true);
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'השלמת נתוני המאגר נכשלה', true);
    } finally {
      setBusyAction(null);
    }
  };

  const handleToggleScraperVisibility = async (next: boolean) => {
    setBusyAction('toggle_visibility');
    onShowScraperSourcesChange?.(next);
    try {
      await callScraperApi({
        action: 'set_show_scraper_sources',
        enabled: next,
      });
      onNotify(
        next
          ? 'מקורות הסקרייפר מוצגים כעת בחיפוש המזון עבור חשבון המנהל בלבד.'
          : 'מקורות הסקרייפר הוסתרו בחיפוש המזון גם אצל המנהל (מוצג מותג המוצר בלבד).'
      );
    } catch (err) {
      onShowScraperSourcesChange?.(!next);
      onNotify(
        err instanceof Error ? err.message : 'שמירת הגדרת התצוגה נכשלה',
        true
      );
    } finally {
      setBusyAction(null);
    }
  };

  const handleToggleSemanticSearch = async (next: boolean) => {
    setBusyAction('toggle_semantic');
    onSemanticSearchChange?.(next);
    try {
      await callScraperApi({
        action: 'set_semantic_search',
        enabled: next,
      });
      onNotify(
        next
          ? 'החיפוש הסמנטי המתקדם הופעל (pgvector RRF + מילים נרדפות + שכתוב סקרייפרים + AI Grounding).'
          : 'החיפוש הסמנטי הושבת — האפליקציה פועלת כעת בארכיטקטורת החיפוש הלקסיקלית הקיימת.'
      );
    } catch (err) {
      onSemanticSearchChange?.(!next);
      onNotify(
        err instanceof Error ? err.message : 'שמירת הגדרת החיפוש הסמנטי נכשלה',
        true
      );
    } finally {
      setBusyAction(null);
    }
  };

  const handleBackfillEmbeddings = async () => {
    if (!confirmVercelRun('embeddings')) return;
    setBusyAction('backfill_embeddings');
    setLastEmbedError(null);
    embedCancelRef.current = false;
    let addedTotal = 0;
    let batchNum = 0;
    let rateLimitWaits = 0;
    const initialEmbedded = Number(report?.sqlCatalogStats?.embeddedCount || 0);
    const initialTotal = Number(report?.sqlCatalogStats?.totalCount || 0);
    setEmbedProgress({
      batchNum: 0,
      addedTotal: 0,
      embeddedCount: initialEmbedded,
      totalCount: initialTotal,
      remaining: Math.max(0, initialTotal - initialEmbedded),
    });

    const sleepWithCancelCheck = async (seconds: number, note: string): Promise<boolean> => {
      for (let s = seconds; s > 0; s--) {
        if (embedCancelRef.current) return false;
        setEmbedProgress((prev) =>
          prev
            ? {
                ...prev,
                waitSecondsLeft: s,
                statusNote: note,
              }
            : null
        );
        await new Promise((r) => setTimeout(r, 1000));
      }
      if (embedCancelRef.current) return false;
      setEmbedProgress((prev) =>
        prev ? { ...prev, waitSecondsLeft: undefined, statusNote: undefined } : null
      );
      return true;
    };

    try {
      for (let i = 0; i < 600; i++) {
        if (embedCancelRef.current) {
          onNotify(
            `האינדוקס נעצר ידנית לאחר ${addedTotal.toLocaleString(
              'he-IL'
            )} Embeddings (ההתקדמות נשמרה ב-DB).`
          );
          break;
        }

        batchNum += 1;
        const data = await callScraperApi(
          {
            action: 'backfill_embeddings',
            pages: 50,
          },
          { allowRateLimitPayload: true }
        );
        if (data.report) onReportUpdate(data.report);

        const embeddedNow = Number(data.embedded || 0);
        const remaining = Number(
          data.remainingEstimate ??
            Math.max(
              0,
              Number(data.report?.sqlCatalogStats?.totalCount || initialTotal) -
                Number(data.report?.sqlCatalogStats?.embeddedCount || initialEmbedded)
            )
        );
        addedTotal += embeddedNow;

        const nextStats = data.report?.sqlCatalogStats;
        const totalCount = Number(nextStats?.totalCount ?? initialTotal);
        const embeddedCount = Number(
          nextStats?.embeddedCount ?? initialEmbedded + addedTotal
        );

        setEmbedProgress({
          batchNum,
          addedTotal,
          embeddedCount,
          totalCount,
          remaining,
        });

        // 1. שגיאה אמיתית שאינה מגבלת דקה חולפת (למשל מפתח שגוי או מכסה יומית מלאה)
        if (!data.ok && (!data.rateLimited || data.isDailyQuota)) {
          const exactErr = data.isDailyQuota
            ? `מכסת Gemini היומית מוצתה להיום (${data.error || '429 PerDay'}). האינדוקס ימשיך אוטומטית בלילה ב-Cron או מחר. (${addedTotal} נשמרו כעת)`
            : data.error || 'אינדוקס Embeddings נכשל';
          setLastEmbedError(exactErr);
          onNotify(exactErr, true);
          break;
        }

        // 2. סיום מלא של כל הטבלה
        if (remaining === 0 && (data.ok || embeddedCount >= totalCount)) {
          if (addedTotal === 0) {
            onNotify(
              `כל ${embeddedCount.toLocaleString('he-IL')} המוצרים בטבלה כבר מאונדקסים עם Embeddings סמנטיים!`
            );
          } else {
            onNotify(
              `האינדוקס הסמנטי הושלם במלואו! נוספו ${addedTotal.toLocaleString(
                'he-IL'
              )} Embeddings (סה״כ ${embeddedCount.toLocaleString('he-IL')} / ${totalCount.toLocaleString('he-IL')}).`
            );
          }
          break;
        }

        // 3. מגבלת קצב רגעית של Google החינמי (429/timeout): ממתינים אוטומטית בספירה לאחור וממשיכים בלי לקרוס
        if (data.rateLimited && !data.isDailyQuota) {
          rateLimitWaits += 1;
          if (rateLimitWaits > 12) {
            const msg = `Google החזיר שוב ושוב הגבלת קצב (${data.error || '429'}). מה שכבר אונדקס (${addedTotal}) נשמר ב-DB — תוכל להמשיך שוב בעוד דקה.`;
            setLastEmbedError(msg);
            onNotify(msg, true);
            break;
          }
          const waitSec = Math.max(8, Math.min(75, Number(data.retryAfterSec) || 22));
          const shouldContinue = await sleepWithCancelCheck(
            waitSec,
            `מגבלת קצב זמנית ב-Google החינמי (${data.errorStatus || 429}) — ממתין אוטומטית וממשיך...`
          );
          if (!shouldContinue) {
            onNotify(
              `האינדוקס נעצר ידנית לאחר ${addedTotal.toLocaleString(
                'he-IL'
              )} Embeddings (התקדמות נשמרה ב-DB, נותרו כ-${remaining.toLocaleString('he-IL')}).`
            );
            break;
          }
          continue;
        }

        if (embeddedNow === 0) {
          const msg =
            data.error ||
            `האינדוקס נעצר לאחר ${addedTotal.toLocaleString('he-IL')} עדכונים — נותרו כ-${remaining.toLocaleString('he-IL')} מוצרים.`;
          setLastEmbedError(msg);
          onNotify(msg, true);
          break;
        }

        rateLimitWaits = 0;

        if (embedCancelRef.current) {
          onNotify(
            `האינדוקס נעצר ידנית לאחר ${addedTotal.toLocaleString(
              'he-IL'
            )} Embeddings (התקדמות נשמרה ב-DB, נותרו כ-${remaining.toLocaleString('he-IL')}).`
          );
          break;
        }

        // הפוגה עדינה של ~2 שניות בין אצוות של 50 כדי שלא לחצות TPM/RPM בחינם
        const keepGoing = await sleepWithCancelCheck(
          2,
          'קצב עדין למניעת חסימת Google החינמי...'
        );
        if (!keepGoing) {
          onNotify(
            `האינדוקס נעצר ידנית לאחר ${addedTotal.toLocaleString(
              'he-IL'
            )} Embeddings (התקדמות נשמרה ב-DB, נותרו כ-${remaining.toLocaleString('he-IL')}).`
          );
          break;
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'אינדוקס Embeddings נכשל';
      setLastEmbedError(msg);
      onNotify(msg, true);
    } finally {
      setBusyAction(null);
      setEmbedProgress(null);
    }
  };

  const results: ScraperHealthResult[] = report?.results || [];
  const brokenList = results.filter((r) => r.status === 'broken');
  const checkpointMap = new Map(
    (report?.checkpoints || []).map((cp) => [cp.sourceId, cp] as const)
  );
  // Open Food Facts + 12 scrapers + Shufersal (checkpoint-only source)
  const totalSyncSourcesCount = Math.max(results.length, 12) + 2;
  const recentCutoffMs = Date.now() - 12 * 3600_000;
  const completedRecentSourcesCount = (report?.checkpoints || []).filter((cp) => {
    if (cp.sourceId === 'openfoodfacts_dump') return false; // monitoring row of the bulk import, not a sync source
    const doneMs = cp.completedFullCycleAt ? Date.parse(cp.completedFullCycleAt) : NaN;
    return (
      cp.status === 'completed' &&
      (cp.cycleCount ?? 0) > 0 &&
      Number.isFinite(doneMs) &&
      doneMs >= recentCutoffMs
    );
  }).length;

  const resolveSourceLabel = (sourceId?: string | null): string => {
    if (!sourceId) return '';
    if (sourceId === 'openfoodfacts') return 'Open Food Facts ישראל';
    if (sourceId === 'shufersal') return 'שופרסל אונליין';
    return results.find((r) => r.id === sourceId)?.name || sourceId;
  };

  const runBackfillImagesLoop = async (opts: {
    fromAutoAll?: boolean;
    catalogSummaryPrefix?: string;
    initialPendingCount?: number;
  } = {}) => {
    setBusyAction('backfill_images');
    imageCancelRef.current = false;
    let syncedTotal = 0;
    let recoveredTotal = 0;
    let failedTotal = 0;
    let remaining =
      opts.initialPendingCount ?? Number(report?.sqlCatalogStats?.pendingImageCount || 0);
    setImageSyncProgress({
      batchNum: 0,
      syncedTotal: 0,
      recoveredTotal: 0,
      failedTotal: 0,
      remainingPending: remaining,
    });

    try {
      for (let b = 1; b <= 250; b++) {
        if (imageCancelRef.current || (opts.fromAutoAll && catalogCancelRef.current)) {
          onNotify(
            `${opts.catalogSummaryPrefix ? `${opts.catalogSummaryPrefix} · ` : ''}העלאת התמונות נעצרה ידנית (הועלו ${syncedTotal.toLocaleString('he-IL')} ל-R2, נותרו ${remaining.toLocaleString('he-IL')}).`
          );
          break;
        }
        const data = await callScraperApi({
          action: 'backfill_images',
          limit: 25,
          // intermediate reports are ignored by this loop: ask for the report only on the last batch
          includeReport: 'when_done',
        });
        if (data.report) onReportUpdate(data.report);

        if (!data.r2Configured) {
          onNotify(
            'Cloudflare R2 טרם הוגדר במשתני הסביבה (CLOUDFLARE_ACCOUNT_ID / R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY). כתובות התמונות כבר נשמרות ב-DB ויועלו מיד עם הזנת המפתחות.',
            true
          );
          break;
        }

        syncedTotal += Number(data.synced || 0);
        recoveredTotal += Number(data.recovered || 0);
        failedTotal += Number(data.failed || 0);
        remaining = Number(data.remainingPending ?? 0);

        setImageSyncProgress({
          batchNum: b,
          syncedTotal,
          recoveredTotal,
          failedTotal,
          remainingPending: remaining,
        });

        if (!data.ok) {
          onNotify(data.error || 'סנכרון תמונות נכשל', true);
          break;
        }
        if (remaining === 0 || Number(data.processed || 0) === 0) {
          if (!opts.fromAutoAll && syncedTotal === 0 && recoveredTotal === 0) {
            onNotify(
              'תור התמונות ריק (0 ממתינות). לחץ על "סנכרן קטלוג + תמונות ברצף" כדי לאסוף קישורי תמונות מהאתרים ולהעלות אוטומטית.',
              true
            );
          } else {
            onNotify(
              `${opts.catalogSummaryPrefix ? `${opts.catalogSummaryPrefix} · ` : ''}סנכרון תמונות ל-Cloudflare R2 הושלם! הועלו ${syncedTotal.toLocaleString('he-IL')}, שוחזרו ${recoveredTotal.toLocaleString('he-IL')}${failedTotal > 0 ? ` (${failedTotal} נכשלו)` : ''}.`
            );
          }
          break;
        }
      }
    } finally {
      setImageSyncProgress(null);
      void loadDiagnostics();
    }
  };

  const handleSyncCatalogStep = async (startFresh = false) => {
    if (!confirmVercelRun('catalog')) return;
    setBusyAction('sync_step');
    catalogCancelRef.current = false;
    const cycleCutoffIso = startFresh
      ? new Date().toISOString()
      : new Date(Date.now() - 12 * 3600_000).toISOString();
    const skipSet = new Set<string>();
    const blockedLabels: string[] = [];
    // Expected blocks (e.g. Shufersal vs. foreign IP) — informational only, not an error.
    const expectedBlockedNotes: string[] = [];
    let insertedTotal = 0;
    let updatedTotal = 0;
    let skippedTotal = 0;
    let queuedImagesTotal = 0;
    let latestReport: ScraperSuiteReport | null = report;
    let completedSources = startFresh ? 0 : completedRecentSourcesCount;
    let totalSources = totalSyncSourcesCount;
    let finishedAll = false;

    setCatalogSyncProgress({
      batchNum: 0,
      completedSources,
      totalSources,
      currentSourceName: 'מאתחל...',
      insertedTotal: 0,
      updatedTotal: 0,
      skippedTotal: 0,
      queuedImagesTotal: 0,
      blockedNames: [],
    });

    try {
      for (let batch = 1; batch <= 120; batch++) {
        if (catalogCancelRef.current) {
          onNotify(
            `סנכרון הקטלוג נעצר ידנית לאחר ${completedSources}/${totalSources} מקורות (ההתקדמות נשמרה ב-Checkpoints — לחיצה חוזרת תמשיך מאותה נקודה).`
          );
          break;
        }

        const data = await callScraperApi({
          action: 'sync_catalog_step',
          includeReport: 'when_done',
          cycleCutoffIso,
          skipSourceIds: Array.from(skipSet),
          timeBudgetMs: 26_000,
          maxRequestsPerSource: 4,
          maxItemsPerSource: 90,
          force: startFresh && batch === 1,
        });
        if (data.report) {
          latestReport = data.report;
          onReportUpdate(data.report);
        }

        insertedTotal += Number(data.insertedTotal || 0);
        updatedTotal += Number(data.updatedTotal || 0);
        skippedTotal += Number(data.skippedTotal || 0);
        queuedImagesTotal += Number(data.queuedImagesTotal || 0);
        completedSources = Number(data.completedSourcesCount ?? completedSources);
        totalSources = Number(data.totalSourcesCount ?? totalSources);

        const newlyBlocked: string[] = Array.isArray(data.blockedOrErroredSourceIds)
          ? data.blockedOrErroredSourceIds
          : [];
        for (const bid of newlyBlocked) {
          if (!skipSet.has(bid)) {
            skipSet.add(bid);
            const lbl = resolveSourceLabel(bid);
            if (lbl) blockedLabels.push(lbl);
          }
        }

        const expectedBlocked: string[] = Array.isArray(data.expectedBlockedSourceIds)
          ? data.expectedBlockedSourceIds
          : [];
        for (const eid of expectedBlocked) {
          if (!skipSet.has(eid)) {
            skipSet.add(eid);
            expectedBlockedNotes.push(
              eid === 'shufersal'
                ? 'שופרסל חסום לשרת חו״ל כרגע — ינוסה שוב אוטומטית בסבב הבא / זמין דרך הסקריפט הביתי'
                : `${resolveSourceLabel(eid)} חסום זמנית — ינוסה שוב בסבב הבא`
            );
          }
        }

        const ranNames = Array.isArray(data.steps)
          ? (data.steps as Array<{ sourceId?: string }>)
              .map((s) => resolveSourceLabel(s.sourceId))
              .filter(Boolean)
          : [];
        const currentLabel = data.nextSourceId
          ? `הבא בתור: ${resolveSourceLabel(data.nextSourceId)}`
          : ranNames.join(' · ') || 'מסיים...';

        setCatalogSyncProgress({
          batchNum: batch,
          completedSources,
          totalSources,
          currentSourceName: currentLabel,
          insertedTotal,
          updatedTotal,
          skippedTotal,
          queuedImagesTotal,
          blockedNames: [...blockedLabels],
        });

        const stepCount = Array.isArray(data.steps) ? data.steps.length : 0;
        if (data.allSourcesDone || Number(data.remainingSourcesCount ?? 0) === 0 || stepCount === 0) {
          finishedAll = true;
          break;
        }
      }

      if (finishedAll && !catalogCancelRef.current) {
        const pendingImgs = Number(latestReport?.sqlCatalogStats?.pendingImageCount || 0);
        const catalogSummaryPrefix = `קטלוג (${completedSources}/${totalSources} מקורות: +${insertedTotal.toLocaleString('he-IL')} חדשים, ${updatedTotal.toLocaleString('he-IL')} עודכנו${blockedLabels.length > 0 ? `, דולגו שגיאות: ${blockedLabels.join(', ')}` : ''})${expectedBlockedNotes.length > 0 ? ` · ℹ️ ${expectedBlockedNotes.join(' · ')}` : ''}`;
        if (pendingImgs > 0) {
          setCatalogSyncProgress(null);
          await runBackfillImagesLoop({
            fromAutoAll: true,
            catalogSummaryPrefix,
            initialPendingCount: pendingImgs,
          });
        } else {
          onNotify(`${catalogSummaryPrefix} — הכול מסונכרן!`);
        }
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'שגיאה בסנכרון הקטלוג המדורג', true);
    } finally {
      setBusyAction(null);
      setCatalogSyncProgress(null);
      void loadDiagnostics();
    }
  };

  const mutateDiagnosticsAction = async (
    payload: Record<string, unknown>,
    successMsg?: string
  ) => {
    try {
      const data = await callScraperApi(payload);
      if (data.diagnostics) {
        setDiagnostics(data.diagnostics as ScraperDiagnosticsState);
      } else {
        await loadDiagnostics();
      }
      if (successMsg) onNotify(successMsg);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'שגיאה בעדכון דגימות הדילוג', true);
    }
  };

  const handleIgnoreSkippedTitle = (input: {
    title: string;
    sourceSiteId?: string;
    reason?: string;
  }) =>
    mutateDiagnosticsAction(
      {
        action: 'ignore_skipped_title',
        title: input.title,
        scraperId: input.sourceSiteId,
        reason: input.reason,
      },
      `הכותרת "${input.title.slice(0, 45)}" נחסמה לצמיתות ולא תישמר שוב`
    );

  const handleRemoveIgnoredTitle = (normalizedTitle: string) =>
    mutateDiagnosticsAction(
      {
        action: 'remove_ignored_title',
        normalizedTitle,
      },
      'הכותרת הוסרה מרשימת החסימה'
    );

  const handleDismissSkippedSample = (sampleKey: string) =>
    mutateDiagnosticsAction({
      action: 'dismiss_skipped_sample',
      sampleKey,
    });

  const handleClearSkippedSamples = () =>
    mutateDiagnosticsAction(
      { action: 'clear_skipped_samples' },
      'רשימת הדגימות נוקתה (כותרות חסומות נשמרו)'
    );

  const handleBackfillImages = async () => {
    if (!confirmVercelRun('images')) return;
    setBusyAction('backfill_images');
    try {
      await runBackfillImagesLoop({ fromAutoAll: false });
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'שגיאה בסנכרון תמונות ל-R2', true);
    } finally {
      setBusyAction(null);
      setImageSyncProgress(null);
    }
  };

  const handleDisableSourceImages = async (scraperId: ScraperSourceId, label: string) => {
    setBusyAction(`disable_img:${scraperId}`);
    try {
      const data = await callScraperApi({
        action: 'disable_source_images',
        scraperId,
      });
      if (data.report) onReportUpdate(data.report);
      onNotify(
        `Kill Switch הופעל עבור ${label}: נוטרלו ${Number(data.disabledCount || 0)} רשומות ונמחקו ${Number(data.deletedObjects || 0)} קבצים מ-R2.`
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'כשל בביטול תמונות מקור', true);
    } finally {
      setBusyAction(null);
    }
  };

  const handleRunTestSearch = async (scraperId: ScraperSourceId) => {
    setTestingId(scraperId);
    try {
      const data = await callScraperApi({
        action: 'test_search',
        scraperId,
        query: testQuery.trim() || "קוטג'",
      });
      setTestResults((prev) => ({ ...prev, [scraperId]: data.items || [] }));
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'שגיאה בבדיקת חיפוש חיה', true);
    } finally {
      setTestingId(null);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      {/* כותרת ופעולות מהירות */}
      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          gap: 16,
        }}
      >
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'flex-start',
            flexWrap: 'wrap',
            gap: 14,
          }}
        >
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Globe size={20} color="currentColor" />
              <h2 style={{ fontSize: 22, fontWeight: 700, lineHeight: 1.25, margin: 0 }}>
                סופרים ישראליים, חנויות טבע וניטור אוטומטי ({results.length || 12} מקורות)
              </h2>
            </div>
            <p
              style={{
                fontSize: 13,
                color: 'var(--text-secondary)',
                margin: '6px 0 0 0',
                lineHeight: 1.5,
              }}
            >
              כל אחד מ-{results.length || 12} האתרים נבדק אוטומטית בחילוץ אמיתי של קלוריות, פחמימות, חלבונים ושומן —
              ומוצריו מסונכרנים כחלק ממאגר האפליקציה של המתאמנים.
            </p>
          </div>

          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button
              type="button"
              disabled={Boolean(busyAction) || loading}
              onClick={handleCheckAll}
              className="btn-volt"
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 6,
                height: 52,
                padding: '0 20px',
                fontSize: 15,
                fontWeight: 700,
                cursor: 'pointer',
              }}
            >
              {busyAction === 'check_all' || loading ? (
                <Loader2 size={15} className="spot-spinner" />
              ) : (
                <Activity size={15} />
              )}
              <span>
                {busyAction === 'check_all'
                  ? `בודק ${results.length || 12} אתרים...`
                  : `בדוק את כל ${results.length || 12} הסקרייפרים עכשיו`}
              </span>
            </button>

            <button
              type="button"
              disabled={Boolean(busyAction) || loading}
              onClick={handleSyncAll}
              className="btn-surface"
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 6,
                height: 52,
                padding: '0 18px',
                fontSize: 15,
                fontWeight: 600,
                cursor: 'pointer',
                borderColor: 'var(--line-2)',
              }}
            >
              {busyAction === 'sync_catalog' ? (
                <Loader2 size={15} className="spot-spinner" />
              ) : (
                <Database size={15} color="currentColor" />
              )}
              <span>
                {busyAction === 'sync_catalog'
                  ? 'מסנכרן למאגר...'
                  : 'סנכרן מוצרים למאגר האפליקציה'}
              </span>
            </button>
          </div>
        </div>

        {/* הגדרות מנהל ייעודיות: נראות סקרייפרים + מנוע חיפוש סמנטי */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div
            className="pro-card"
            style={{
              padding: '12px 16px',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 12,
              flexWrap: 'wrap',
              borderColor: showScraperSourcesToAdmin ? 'var(--accent)' : 'var(--border-subtle)',
            }}
          >
            <div style={{ display: 'flex', flexDirection: 'column', gap: 2, flex: '1 1 260px' }}>
              <span style={{ fontSize: 13.5, fontWeight: 800 }}>
                הצג מקור סקרייפר וסינון לפי רשת/סקרייפר בחיפוש המזון
              </span>
              <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                ברירת מחדל: מוסתר לכלל המשתמשים (כולל מנהל). הפעלה מציגה למנהל המערכת בלבד את שם האתר ממנו הגיע המוצר ואת מסנן האתרים.
              </span>
            </div>
            <Switch
              color="orange"
              size="md"
              disabled={busyAction === 'toggle_visibility'}
              checked={Boolean(showScraperSourcesToAdmin)}
              onChange={(e) => void handleToggleScraperVisibility(e.currentTarget.checked)}
              label={showScraperSourcesToAdmin ? 'מוצג למנהל' : 'מוסתר (מותג בלבד)'}
            />
          </div>

          <div
            className="pro-card"
            style={{
              padding: '12px 16px',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 12,
              flexWrap: 'wrap',
              borderColor: semanticSearchEnabled ? 'var(--accent)' : 'var(--border-subtle)',
            }}
          >
            <div style={{ display: 'flex', flexDirection: 'column', gap: 3, flex: '1 1 280px' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <span style={{ fontSize: 13.5, fontWeight: 800 }}>
                  חיפוש סמנטי מתקדם ב-DB, בסקרייפרים ובזיהוי AI
                </span>
                <span
                  style={{
                    fontSize: 11,
                    fontWeight: 700,
                    padding: '2px 8px',
                    borderRadius: 999,
                    background: semanticSearchEnabled
                      ? 'rgba(74, 222, 128, 0.14)'
                      : 'var(--surface-2)',
                    color: semanticSearchEnabled ? 'var(--ok-text)' : 'var(--text-muted)',
                  }}
                >
                  {semanticSearchEnabled ? 'מופעל (Hybrid + pgvector RRF)' : 'כבוי (מצב לקסיקלי קיים)'}
                </span>
              </div>
              <span style={{ fontSize: 12, color: 'var(--text-secondary)', lineHeight: 1.45 }}>
                ברירת מחדל: כבוי (הארכיטקטורה הקיימת ממשיכה לעבוד ללא שינוי). בהפעלה: מילים נרדפות בעברית/אנגלית,
                מיזוג וקטורי <bdi dir="ltr"><code>halfvec RRF</code></bdi>, שכתוב שאילתות חי בסקרייפרים והתאמת AI משופרת תוך נעילת אחוזי שומן ואילוצי תזונה.
                {!embeddingConfigured ? ' · שים לב: חסר GEMINI_API_KEY ליצירת וקטורים.' : ''}
              </span>
            </div>
            <Switch
              color="orange"
              size="md"
              disabled={busyAction === 'toggle_semantic'}
              checked={Boolean(semanticSearchEnabled)}
              onChange={(e) => void handleToggleSemanticSearch(e.currentTarget.checked)}
              label={semanticSearchEnabled ? 'סמנטי פעיל' : 'ארכיטקטורה קיימת'}
            />
          </div>
        </div>

        {/* באנר חיווי תקלה או תקינות */}
        {brokenList.length > 0 ? (
          <div
            style={{
              padding: '12px 14px',
              borderRadius: 18,
              background: 'var(--surface-2)',
              border: '1px solid var(--line-2)',
              display: 'flex',
              alignItems: 'flex-start',
              gap: 10,
            }}
          >
            <ShieldAlert size={18} color="var(--danger-text)" style={{ flexShrink: 0, marginTop: 2 }} />
            <div style={{ fontSize: 12.5, lineHeight: 1.55 }}>
              <strong style={{ color: 'var(--danger-text)' }}>
                התראת תחזוקה: {brokenList.length} מתוך {results.length} הסקרייפרים נכשלו בבדיקה ודורשים עדכון!
              </strong>
              <div style={{ color: 'var(--text-secondary)', marginTop: 2 }}>
                אתרים עם תקלה:{' '}
                {brokenList.map((b) => `${b.name} (${b.domain})`).join(' · ')}
              </div>
            </div>
          </div>
        ) : report && report.totalHealthy === results.length && results.length > 0 ? (
          <div
            style={{
              padding: '10px 14px',
              borderRadius: 18,
              background: 'var(--surface-2)',
              border: '1px solid var(--line-2)',
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              fontSize: 12.5,
              color: 'var(--ok-text)',
            }}
          >
            <CheckCircle2 size={16} />
            <span>
              כל <strong>{report.totalHealthy}/{results.length}</strong> הסקרייפרים עובדים תקין ומחלצים
              קלוריות, חלבונים, פחמימות ושומנים ללא צורך בעדכון קוד.
            </span>
          </div>
        ) : null}

        {/* כרטיסיות KPI עליונות */}
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
            gap: 10,
          }}
        >
          <div
            style={{
              padding: 16,
              borderRadius: 22,
              background: 'var(--card)',
              border: '1px solid var(--line)',
            }}
          >
            <div style={{ fontSize: 13, color: 'var(--text-muted)' }}>סטטוס סקרייפרים</div>
            <div className="num-mono" style={{ fontSize: 26, fontWeight: 700, marginTop: 4 }}>
              <span>{report?.totalHealthy ?? 0}</span>
              <span style={{ color: 'var(--text-muted)', fontSize: 14 }}> / {results.length || 12} תקינים</span>
            </div>
            <div style={{ fontSize: 13, color: 'var(--text-secondary)', marginTop: 2 }}>
              שבורים: {report?.totalBroken ?? 0} · ממתינים/אזהרה: {report?.totalWarning ?? 0}
            </div>
          </div>

          <div
            style={{
              padding: 16,
              borderRadius: 22,
              background: 'var(--card)',
              border: '1px solid var(--line)',
            }}
          >
            <div style={{ fontSize: 13, color: 'var(--text-muted)' }}>מוצרים שמורים במאגר</div>
            <div
              className="num-mono"
              style={{ fontSize: 26, fontWeight: 700, marginTop: 4 }}
            >
              {Math.max(
                report?.totalScrapedCatalogItems ?? 0,
                report?.sqlCatalogStats?.totalCount ?? 0
              ).toLocaleString('he-IL')}
            </div>
            <div style={{ fontSize: 13, color: 'var(--text-secondary)', marginTop: 2 }}>
              {report?.sqlCatalogStats?.available
                ? `טבלת SQL מאונדקסת (${report.sqlCatalogStats.totalCount.toLocaleString('he-IL')} שורות) + חיפוש חי`
                : '+ חיפוש חי על 25,000+ פריטים בזמן אמת'}
            </div>
          </div>

          <div
            style={{
              padding: 16,
              borderRadius: 22,
              background: 'var(--card)',
              border: '1px solid var(--line)',
            }}
          >
            <div style={{ fontSize: 13, color: 'var(--text-muted)' }}>בדיקה אוטומטית אחרונה</div>
            <div className="num-mono" style={{ fontSize: 14, fontWeight: 800, marginTop: 6 }}>
              {formatHeDateTime(report?.lastCheckedAt)}
            </div>
            <div style={{ fontSize: 13, color: 'var(--text-secondary)', marginTop: 2 }}>
              טריגר:{' '}
              {report?.trigger === 'auto'
                ? 'אוטומטי בדשבורד'
                : report?.trigger === 'cron'
                  ? 'Cron מתוזמן'
                  : 'ידני'}
            </div>
          </div>

          <div
            style={{
              padding: 16,
              borderRadius: 22,
              background: 'var(--card)',
              border: '1px solid var(--line)',
            }}
          >
            <div style={{ fontSize: 13, color: 'var(--text-muted)' }}>לוח בדיקה אוטומטית</div>
            <div className="num-mono" style={{ fontSize: 14, fontWeight: 800, marginTop: 6 }}>
              כל 6 שעות + Cron יומי
            </div>
            <div style={{ fontSize: 13, color: 'var(--text-secondary)', marginTop: 2 }}>
              הבאה החל מ: {formatHeDateTime(report?.nextAutoCheckAt)}
            </div>
          </div>
        </div>
      </div>

      {/* טבלת SQL קבועה למוצרי סופרים (שופרסל + OpenFoodFacts + קאש חיפוש/ברקוד) */}
      <div
        className="pro-card"
        style={{
          padding: 16,
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          flexWrap: 'wrap',
          gap: 12,
          borderColor: report?.sqlCatalogStats?.available
            ? 'var(--surface-2)'
            : 'var(--line-2)',
        }}
      >
        <div style={{ minWidth: 260, flex: 1 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <Database size={16} color="currentColor" />
            <strong style={{ fontSize: 13.5 }}>
              טבלת SQL מאונדקסת (<bdi dir="ltr"><code>food_catalog_items</code></bdi>) — שופרסל, ברקוד ושמירת חיפושים
            </strong>
            <span
              style={{
                fontSize: 13,
                fontWeight: 800,
                padding: '2px 8px',
                borderRadius: 999,
                background: report?.sqlCatalogStats?.available
                  ? 'rgba(74, 222, 128, 0.14)'
                  : 'rgba(250, 204, 21, 0.14)',
                color: report?.sqlCatalogStats?.available ? 'var(--ok-text)' : 'var(--warn-text)',
              }}
            >
              {report?.sqlCatalogStats?.available ? 'מחובר ופעיל' : 'ממתין להרצת SQL ב-Supabase'}
            </span>
          </div>
          <div style={{ fontSize: 12.5, color: 'var(--text-secondary)', marginTop: 6, lineHeight: 1.55 }}>
            {report?.sqlCatalogStats?.available ? (
              <>
                סה״כ שמור בטבלת SQL (ללא עומס RAM):{' '}
                <strong className="num-mono" style={{ color: 'var(--text-primary)' }}>
                  {report.sqlCatalogStats.totalCount.toLocaleString('he-IL')}
                </strong>{' '}
                מוצרים · שופרסל:{' '}
                <strong className="num-mono">
                  {(report.sqlCatalogStats.bySource?.shufersal || 0).toLocaleString('he-IL')}
                </strong>{' '}
                · OpenFoodFacts ישראל:{' '}
                <strong className="num-mono">
                  {(report.sqlCatalogStats.bySource?.openfoodfacts || 0).toLocaleString('he-IL')}
                </strong>{' '}
                ·{' '}
                {report.sqlCatalogStats.semanticReady ? (
                  <>
                    מאונדקס סמנטית (pgvector):{' '}
                    <strong className="num-mono" style={{ color: 'var(--text-primary)' }}>
                      {(report.sqlCatalogStats.embeddedCount || 0).toLocaleString('he-IL')}
                    </strong>{' '}
                    / {report.sqlCatalogStats.totalCount.toLocaleString('he-IL')}
                  </>
                ) : (
                  <>
                    סמנטי: ממתין למיגרציה{' '}
                    <bdi dir="ltr"><code>20261126_semantic_food_search.sql</code></bdi>
                  </>
                )}
                . כל חיפוש חי או סריקת ברקוד של מתאמן נשמר אוטומטית לטבלה!
              </>
            ) : (
              <>
                העתק והרץ את <bdi dir="ltr"><code>supabase/schema.sql</code></bdi> ב-SQL Editor של Supabase כדי להפעיל אחסון
                לאלפי מוצרי שופרסל, OpenFoodFacts וקאש אוטומטי לחיפושים וברקודים.
              </>
            )}
          </div>

          {checkpointMap.get('shufersal')?.status === 'error' &&
            checkpointMap.get('shufersal')?.lastError?.includes('חסום') && (
              <div
                style={{
                  marginTop: 6,
                  fontSize: 12,
                  color: 'var(--text-secondary)',
                  lineHeight: 1.5,
                }}
              >
                ℹ️ שופרסל: חסום לשרת חו״ל כרגע — ינוסה שוב אוטומטית בסבב הבא / זמין דרך הסקריפט הביתי (
                <bdi dir="ltr"><code>seed-shufersal.mjs</code></bdi>). שאר המקורות לא מושפעים.
              </div>
            )}

          {report?.sqlCatalogStats?.available && (
            <div
              style={{
                display: 'flex',
                flexWrap: 'wrap',
                gap: 6,
                marginTop: 8,
              }}
            >
              {typeof report.sqlCatalogStats.withBrandCount === 'number' && (
                <span
                  className="num-mono"
                  style={{
                    fontSize: 11.5,
                    fontWeight: 700,
                    padding: '3px 9px',
                    borderRadius: 999,
                    background: 'var(--surface-2)',
                    border: '1px solid var(--border-subtle)',
                    color: 'var(--text-secondary)',
                  }}
                >
                  עם מותג: {report.sqlCatalogStats.withBrandCount.toLocaleString('he-IL')} /{' '}
                  {report.sqlCatalogStats.totalCount.toLocaleString('he-IL')}
                </span>
              )}
              {typeof report.sqlCatalogStats.withBarcodeCount === 'number' && (
                <span
                  className="num-mono"
                  style={{
                    fontSize: 11.5,
                    fontWeight: 700,
                    padding: '3px 9px',
                    borderRadius: 999,
                    background: 'var(--surface-2)',
                    border: '1px solid var(--border-subtle)',
                    color: 'var(--text-secondary)',
                  }}
                >
                  עם ברקוד: {report.sqlCatalogStats.withBarcodeCount.toLocaleString('he-IL')} /{' '}
                  {report.sqlCatalogStats.totalCount.toLocaleString('he-IL')}
                </span>
              )}
              {typeof report.sqlCatalogStats.withPackageUnitCount === 'number' && (
                <span
                  className="num-mono"
                  style={{
                    fontSize: 11.5,
                    fontWeight: 700,
                    padding: '3px 9px',
                    borderRadius: 999,
                    background: 'var(--surface-2)',
                    border: '1px solid var(--border-subtle)',
                    color: 'var(--text-secondary)',
                  }}
                >
                  עם מידות אריזה: {report.sqlCatalogStats.withPackageUnitCount.toLocaleString('he-IL')} /{' '}
                  {report.sqlCatalogStats.totalCount.toLocaleString('he-IL')}
                </span>
              )}
              {typeof report.sqlCatalogStats.withImageCount === 'number' && (
                <span
                  className="num-mono"
                  style={{
                    fontSize: 11.5,
                    fontWeight: 800,
                    padding: '3px 9px',
                    borderRadius: 999,
                    background: 'rgba(56, 189, 248, 0.12)',
                    border: '1px solid rgba(56, 189, 248, 0.35)',
                    color: 'var(--text-primary)',
                  }}
                >
                  תמונות R2: {report.sqlCatalogStats.withImageCount.toLocaleString('he-IL')} /{' '}
                  {report.sqlCatalogStats.totalCount.toLocaleString('he-IL')}
                  {(report.sqlCatalogStats.pendingImageCount || 0) > 0
                    ? ` (ממתינות: ${report.sqlCatalogStats.pendingImageCount?.toLocaleString('he-IL')})`
                    : ''}
                </span>
              )}
              {typeof report.sqlCatalogStats.completeItemsCount === 'number' && (
                <span
                  className="num-mono"
                  style={{
                    fontSize: 11.5,
                    fontWeight: 700,
                    padding: '3px 9px',
                    borderRadius: 999,
                    background: 'var(--surface-2)',
                    border: '1px solid var(--border-subtle)',
                    color: 'var(--text-secondary)',
                  }}
                >
                  פריטים שלמים: {report.sqlCatalogStats.completeItemsCount.toLocaleString('he-IL')}
                </span>
              )}
              <span
                className="num-mono"
                style={{
                  fontSize: 11.5,
                  fontWeight: 800,
                  padding: '3px 9px',
                  borderRadius: 999,
                  background:
                    completedRecentSourcesCount >= totalSyncSourcesCount
                      ? 'rgba(74, 222, 128, 0.14)'
                      : completedRecentSourcesCount > 0
                        ? 'rgba(250, 204, 21, 0.14)'
                        : 'var(--surface-2)',
                  border: '1px solid var(--border-subtle)',
                  color:
                    completedRecentSourcesCount >= totalSyncSourcesCount
                      ? 'var(--ok-text)'
                      : completedRecentSourcesCount > 0
                        ? 'var(--warn-text)'
                        : 'var(--text-secondary)',
                }}
              >
                {completedRecentSourcesCount >= totalSyncSourcesCount
                  ? `סבב מקורות (12h): ${completedRecentSourcesCount}/${totalSyncSourcesCount} הושלמו ✓`
                  : `סבב מקורות (12h): ${completedRecentSourcesCount}/${totalSyncSourcesCount} הושלמו`}
              </span>
              {report.sqlCatalogStats.semanticReady && (
                <span
                  className="num-mono"
                  style={{
                    fontSize: 11.5,
                    fontWeight: 800,
                    padding: '3px 9px',
                    borderRadius: 999,
                    background:
                      (report.sqlCatalogStats.embeddedCount || 0) >=
                        report.sqlCatalogStats.totalCount &&
                      report.sqlCatalogStats.totalCount > 0
                        ? 'rgba(74, 222, 128, 0.14)'
                        : 'rgba(250, 204, 21, 0.14)',
                    color:
                      (report.sqlCatalogStats.embeddedCount || 0) >=
                        report.sqlCatalogStats.totalCount &&
                      report.sqlCatalogStats.totalCount > 0
                        ? 'var(--ok-text)'
                        : 'var(--warn-text)',
                  }}
                >
                  {(report.sqlCatalogStats.embeddedCount || 0) >=
                    report.sqlCatalogStats.totalCount &&
                  report.sqlCatalogStats.totalCount > 0
                    ? `Embeddings מלא: ${report.sqlCatalogStats.embeddedCount?.toLocaleString('he-IL')}/${report.sqlCatalogStats.totalCount.toLocaleString('he-IL')} ✓`
                    : `Embeddings: ${(report.sqlCatalogStats.embeddedCount || 0).toLocaleString('he-IL')}/${report.sqlCatalogStats.totalCount.toLocaleString('he-IL')}`}
                </span>
              )}
              {lastMetaBackfillSummary && lastMetaBackfillSummary.completedAll && (
                <span
                  style={{
                    fontSize: 11.5,
                    fontWeight: 800,
                    padding: '3px 9px',
                    borderRadius: 999,
                    background: 'rgba(74, 222, 128, 0.14)',
                    color: 'var(--ok-text)',
                  }}
                >
                  {lastMetaBackfillSummary.updatedTotal === 0
                    ? `סריקת מותגים/ברקודים/מידות הושלמה על כל ${lastMetaBackfillSummary.scanned.toLocaleString('he-IL')} השורות ✓`
                    : `עודכנו ${lastMetaBackfillSummary.updatedTotal} שורות מתוך ${lastMetaBackfillSummary.scanned.toLocaleString('he-IL')} ✓`}
                </span>
              )}
            </div>
          )}

          {busyAction === 'backfill_embeddings' && embedProgress && (
            <div
              style={{
                marginTop: 10,
                padding: '10px 12px',
                borderRadius: 12,
                background: 'var(--surface-2)',
                border: '1px solid var(--border-subtle)',
                display: 'flex',
                flexDirection: 'column',
                gap: 6,
              }}
            >
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  gap: 8,
                  flexWrap: 'wrap',
                  fontSize: 12,
                  fontWeight: 700,
                }}
              >
                <span>
                  אצווה #{embedProgress.batchNum} (50/סבב) · נוספו{' '}
                  {embedProgress.addedTotal.toLocaleString('he-IL')} · כיסוי:{' '}
                  {embedProgress.embeddedCount.toLocaleString('he-IL')} /{' '}
                  {Math.max(embedProgress.totalCount, embedProgress.embeddedCount).toLocaleString('he-IL')} (
                  {embedProgress.totalCount > 0
                    ? Math.min(
                        100,
                        Math.round(
                          (embedProgress.embeddedCount / embedProgress.totalCount) * 100
                        )
                      )
                    : 0}
                  %)
                </span>
                <button
                  type="button"
                  onClick={() => {
                    embedCancelRef.current = true;
                  }}
                  style={{
                    padding: '3px 10px',
                    borderRadius: 999,
                    border: '1px solid var(--line-2)',
                    background: 'var(--card)',
                    color: 'var(--danger-text)',
                    fontSize: 11.5,
                    fontWeight: 800,
                    cursor: 'pointer',
                  }}
                >
                  עצור אינדוקס
                </button>
              </div>
              <div
                style={{
                  height: 6,
                  borderRadius: 999,
                  background: 'var(--card)',
                  overflow: 'hidden',
                }}
              >
                <div
                  style={{
                    height: '100%',
                    width: `${
                      embedProgress.totalCount > 0
                        ? Math.min(
                            100,
                            Math.round(
                              (embedProgress.embeddedCount / embedProgress.totalCount) * 100
                            )
                          )
                        : 15
                    }%`,
                    background: embedProgress.waitSecondsLeft
                      ? 'var(--warn-text)'
                      : 'var(--accent)',
                    transition: 'width 240ms ease',
                  }}
                />
              </div>
              {embedProgress.statusNote && (
                <div style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
                  {embedProgress.statusNote}
                  {typeof embedProgress.waitSecondsLeft === 'number'
                    ? ` (${embedProgress.waitSecondsLeft} שנ׳)`
                    : ''}
                </div>
              )}
            </div>
          )}

          {lastEmbedError && busyAction !== 'backfill_embeddings' && (
            <div
              style={{
                marginTop: 8,
                padding: '8px 12px',
                borderRadius: 10,
                background: 'var(--surface-2)',
                border: '1px solid var(--line-2)',
                fontSize: 12,
                color: 'var(--danger-text)',
                lineHeight: 1.45,
              }}
            >
              <strong>פירוט מ-Gemini:</strong> {lastEmbedError}
            </div>
          )}
          <div style={{ fontSize: 13, color: 'var(--text-muted)', marginTop: 4 }}>
            להרצה מלאה ללא הגבלת זמן על Hetzner VPS / Docker:{' '}
            <bdi dir="ltr">
              <code style={{ color: 'var(--text)', background: 'var(--surface-2)', padding: '2px 8px', borderRadius: 8 }}>
                node scripts/catalog-sync-worker.mjs --direct
              </code>
            </bdi>
          </div>
          {busyAction === 'sync_step' && catalogSyncProgress && (
            <div
              style={{
                marginTop: 8,
                padding: '10px 12px',
                borderRadius: 12,
                background: 'var(--surface-2)',
                border: '1px solid var(--border-subtle)',
                display: 'flex',
                flexDirection: 'column',
                gap: 6,
              }}
            >
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  gap: 8,
                  flexWrap: 'wrap',
                  fontSize: 12,
                  fontWeight: 700,
                }}
              >
                <span>
                  סבב קטלוג אוטומטי #{catalogSyncProgress.batchNum} · הושלמו{' '}
                  {catalogSyncProgress.completedSources}/{catalogSyncProgress.totalSources} מקורות ·{' '}
                  {catalogSyncProgress.currentSourceName}
                </span>
                <button
                  type="button"
                  onClick={() => {
                    catalogCancelRef.current = true;
                  }}
                  style={{
                    padding: '3px 10px',
                    borderRadius: 999,
                    border: '1px solid var(--line-2)',
                    background: 'var(--card)',
                    color: 'var(--danger-text)',
                    fontSize: 11.5,
                    fontWeight: 800,
                    cursor: 'pointer',
                  }}
                >
                  עצור סנכרון
                </button>
              </div>
              <div
                style={{
                  height: 6,
                  borderRadius: 999,
                  background: 'var(--card)',
                  overflow: 'hidden',
                }}
              >
                <div
                  style={{
                    height: '100%',
                    width: `${
                      catalogSyncProgress.totalSources > 0
                        ? Math.max(
                            8,
                            Math.min(
                              100,
                              Math.round(
                                (catalogSyncProgress.completedSources /
                                  catalogSyncProgress.totalSources) *
                                  100
                              )
                            )
                          )
                        : 10
                    }%`,
                    background: 'var(--accent)',
                    transition: 'width 240ms ease',
                  }}
                />
              </div>
              <div className="num-mono" style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
                +{catalogSyncProgress.insertedTotal.toLocaleString('he-IL')} חדשים ·{' '}
                {catalogSyncProgress.updatedTotal.toLocaleString('he-IL')} עודכנו ·{' '}
                {catalogSyncProgress.skippedTotal.toLocaleString('he-IL')} דולגו · נוספו לתור תמונות:{' '}
                {catalogSyncProgress.queuedImagesTotal.toLocaleString('he-IL')}
                {catalogSyncProgress.blockedNames.length > 0
                  ? ` · דולגו עקב שגיאה: ${catalogSyncProgress.blockedNames.join(', ')}`
                  : ''}
              </div>
            </div>
          )}
          {busyAction === 'backfill_images' && imageSyncProgress && (
            <div
              style={{
                marginTop: 8,
                padding: '10px 12px',
                borderRadius: 12,
                background: 'var(--surface-2)',
                border: '1px solid var(--border-subtle)',
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                gap: 8,
                flexWrap: 'wrap',
                fontSize: 12,
                fontWeight: 700,
              }}
            >
              <span>
                סבב תמונות #{imageSyncProgress.batchNum} · הועלו ל-R2:{' '}
                {imageSyncProgress.syncedTotal.toLocaleString('he-IL')} · שוחזרו:{' '}
                {imageSyncProgress.recoveredTotal.toLocaleString('he-IL')} · נותרו בתור:{' '}
                {imageSyncProgress.remainingPending.toLocaleString('he-IL')}
              </span>
              <button
                type="button"
                onClick={() => {
                  imageCancelRef.current = true;
                  catalogCancelRef.current = true;
                }}
                style={{
                  padding: '3px 10px',
                  borderRadius: 999,
                  border: '1px solid var(--line-2)',
                  background: 'var(--card)',
                  color: 'var(--danger-text)',
                  fontSize: 11.5,
                  fontWeight: 800,
                  cursor: 'pointer',
                }}
              >
                עצור העלאת תמונות
              </button>
            </div>
          )}
        </div>

        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <button
            type="button"
            disabled={Boolean(busyAction) || loading}
            onClick={() => void handleSyncCatalogStep(false)}
            className="btn-surface"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
              padding: '8px 14px',
              fontSize: 13,
              fontWeight: 700,
              cursor: 'pointer',
              borderColor: 'var(--line-2)',
            }}
          >
            {busyAction === 'sync_step' ? (
              <Loader2 size={14} className="spot-spinner" />
            ) : (
              <RefreshCw size={14} color="currentColor" />
            )}
            <span>
              {busyAction === 'sync_step'
                ? 'מסנכרן ברצף (ניתן לעצור בכל רגע)...'
                : completedRecentSourcesCount >= totalSyncSourcesCount
                  ? 'כל המקורות סונכרנו ✓ (הפעל סבב חוזר)'
                  : completedRecentSourcesCount > 0
                    ? `המשך סנכרון קטלוג + תמונות ברצף (נותרו ${totalSyncSourcesCount - completedRecentSourcesCount}/${totalSyncSourcesCount})`
                    : 'סנכרן קטלוג + תמונות ברצף (לחיצה אחת)'}
            </span>
          </button>

          {completedRecentSourcesCount > 0 && busyAction !== 'sync_step' && (
            <button
              type="button"
              disabled={Boolean(busyAction) || loading}
              onClick={() => void handleSyncCatalogStep(true)}
              className="btn-surface"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
                padding: '8px 12px',
                fontSize: 12.5,
                fontWeight: 700,
                cursor: 'pointer',
                borderColor: 'var(--line)',
                color: 'var(--text-secondary)',
              }}
            >
              <RefreshCw size={13} color="currentColor" />
              <span>סבב חדש מאפס</span>
            </button>
          )}

          <button
            type="button"
            disabled={Boolean(busyAction) || loading}
            onClick={handleBackfillImages}
            className="btn-surface"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
              padding: '8px 14px',
              fontSize: 13,
              fontWeight: 700,
              cursor: 'pointer',
              borderColor: 'var(--line-2)',
            }}
          >
            {busyAction === 'backfill_images' ? (
              <Loader2 size={14} className="spot-spinner" />
            ) : (
              <ImageIcon size={14} color="currentColor" />
            )}
            <span>
              {busyAction === 'backfill_images'
                ? 'ממיר ל-WebP ומעלה ל-R2...'
                : (report?.sqlCatalogStats?.pendingImageCount || 0) > 0
                  ? `סנכרן תמונות ל-R2 (ממתינות ${report?.sqlCatalogStats?.pendingImageCount?.toLocaleString('he-IL')})`
                  : 'סנכרן תמונות ל-Cloudflare R2'}
            </span>
          </button>
          <button
            type="button"
            disabled={Boolean(busyAction) || loading}
            onClick={handleBackfillCatalogMeta}
            className="btn-surface"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
              padding: '8px 14px',
              fontSize: 13,
              fontWeight: 700,
              cursor: 'pointer',
              borderColor: 'var(--line-2)',
            }}
          >
            {busyAction === 'backfill_meta' ? (
              <Loader2 size={14} className="spot-spinner" />
            ) : (
              <CheckCircle2 size={14} color="currentColor" />
            )}
            <span>
              {busyAction === 'backfill_meta'
                ? 'משלים מותגים, ברקודים ומידות...'
                : 'השלם מותגים, ברקודים ומידות ב-DB'}
            </span>
          </button>

          <button
            type="button"
            disabled={Boolean(busyAction) || loading}
            onClick={handleSyncOpenFoodFacts}
            className="btn-surface"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
              padding: '8px 14px',
              fontSize: 13,
              fontWeight: 700,
              cursor: 'pointer',
              borderColor: 'var(--line-2)',
            }}
          >
            {busyAction === 'sync_off' ? (
              <Loader2 size={14} className="spot-spinner" />
            ) : (
              <Database size={14} color="currentColor" />
            )}
            <span>
              {busyAction === 'sync_off'
                ? 'מייבא מ-OpenFoodFacts...'
                : 'ייבא Open Food Facts ישראל (ברקודים)'}
            </span>
          </button>

          <button
            type="button"
            disabled={Boolean(busyAction) || loading}
            onClick={handleBackfillEmbeddings}
            className="btn-surface"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
              padding: '8px 14px',
              fontSize: 13,
              fontWeight: 700,
              cursor: 'pointer',
              borderColor: 'var(--line-2)',
            }}
          >
            {busyAction === 'backfill_embeddings' ? (
              <Loader2 size={14} className="spot-spinner" />
            ) : (
              <Search size={14} color="currentColor" />
            )}
            <span>
              {busyAction === 'backfill_embeddings'
                ? 'מאנדקס ברצף (ניתן לעצור בכל רגע)...'
                : report?.sqlCatalogStats?.semanticReady &&
                    report.sqlCatalogStats.totalCount > 0 &&
                    (report.sqlCatalogStats.embeddedCount || 0) >=
                      report.sqlCatalogStats.totalCount
                  ? 'כל ה-Embeddings מעודכנים (בדוק שוב) ✓'
                  : report?.sqlCatalogStats?.semanticReady &&
                      report.sqlCatalogStats.totalCount > 0 &&
                      (report.sqlCatalogStats.embeddedCount || 0) > 0
                    ? `המשך אינדוקס ברצף (נותרו ${(
                        report.sqlCatalogStats.totalCount -
                        (report.sqlCatalogStats.embeddedCount || 0)
                      ).toLocaleString('he-IL')})`
                    : 'אנדקס הכל ברצף (Embeddings)'}
            </span>
          </button>
        </div>
      </div>

      {report && (
        <AdminWorkerHealthCard
          checkpoints={liveCheckpoints ?? report.checkpoints ?? []}
          sourceIds={['openfoodfacts', ...results.map((r) => r.id), 'shufersal']}
          labelFor={resolveSourceLabel}
          onRefresh={refreshCheckpoints}
        />
      )}

      <AdminScraperDiagnosticsCard
        diagnostics={diagnostics}
        loading={diagnosticsLoading}
        onRefresh={loadDiagnostics}
        onIgnoreTitle={handleIgnoreSkippedTitle}
        onRemoveIgnoredTitle={handleRemoveIgnoredTitle}
        onDismissSample={handleDismissSkippedSample}
        onClearSamples={handleClearSkippedSamples}
      />

      <AdminCatalogReviewCard onNotify={onNotify} />
      <AdminCatalogMergesCard onNotify={onNotify} />

      {/* גריד הסקרייפרים */}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(330px, 1fr))',
          gap: 12,
        }}
      >
        {results.map((item, idx) => {
          const isCheckingThis = busyAction === `check:${item.id}`;
          const isSyncingThis = busyAction === `sync:${item.id}`;
          const badgeColor =
            item.status === 'healthy'
              ? { bg: 'rgba(74, 222, 128, 0.14)', fg: 'var(--ok-text)', border: 'rgba(74, 222, 128, 0.4)', label: 'תקין' }
              : item.status === 'broken'
                ? { bg: 'rgba(255, 94, 126, 0.14)', fg: '#ff6b8b', border: 'rgba(255, 94, 126, 0.45)', label: 'נשבר — נדרש עדכון' }
                : { bg: 'rgba(250, 204, 21, 0.14)', fg: 'var(--warn-text)', border: 'rgba(250, 204, 21, 0.4)', label: 'ממתין / אזהרה' };

          return (
            <div
              key={item.id}
              className="pro-card"
              style={{
                padding: 16,
                display: 'flex',
                flexDirection: 'column',
                gap: 10,
                borderColor:
                  item.status === 'broken' ? 'rgba(255, 94, 126, 0.5)' : undefined,
              }}
            >
              {/* שורה עליונה: שם האתר + סטטוס */}
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'flex-start' }}>
                <div style={{ minWidth: 0 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                    <span
                      className="num-mono"
                      style={{
                        fontSize: 13,
                        fontWeight: 800,
                        padding: '1px 6px',
                        borderRadius: 6,
                        background: 'var(--surface-2)',
                        color: 'var(--text-muted)',
                      }}
                    >
                      #{idx + 1}
                    </span>
                    <span style={{ fontSize: 14, fontWeight: 800 }}>{item.name}</span>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 4, flexWrap: 'wrap' }}>
                    <a
                      href={item.targetUrl}
                      target="_blank"
                      rel="noreferrer"
                      style={{
                        fontSize: 12.5,
                        color: 'var(--accent-volt)',
                        textDecoration: 'none',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 3,
                      }}
                    >
                      <span>{item.domain}</span>
                      <ExternalLink size={11} />
                    </a>
                    <span style={{ fontSize: 13, color: 'var(--text-muted)' }}>· {item.category}</span>
                  </div>
                </div>

                <span
                  style={{
                    flexShrink: 0,
                    fontSize: 13,
                    fontWeight: 800,
                    padding: '4px 9px',
                    borderRadius: 999,
                    background: badgeColor.bg,
                    color: badgeColor.fg,
                    border: `1px solid ${badgeColor.border}`,
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 4,
                  }}
                >
                  {item.status === 'healthy' ? (
                    <CheckCircle2 size={12} />
                  ) : item.status === 'broken' ? (
                    <AlertTriangle size={12} />
                  ) : (
                    <Clock size={12} />
                  )}
                  <span>{badgeColor.label}</span>
                </span>
              </div>

              <div style={{ fontSize: 12.5, color: 'var(--text-secondary)', lineHeight: 1.4 }}>
                {item.description}
              </div>

              {/* מדדים */}
              <div
                className="num-mono"
                style={{
                  display: 'flex',
                  flexWrap: 'wrap',
                  gap: 8,
                  fontSize: 13,
                  padding: '8px 10px',
                  borderRadius: 16,
                  background: 'var(--surface-2)',
                }}
              >
                <span>היקף: <strong>{item.estimatedCatalogSize}</strong></span>
                <span>· במאגר: <strong style={{ color: 'var(--accent-volt)' }}>{item.syncedCatalogCount}</strong></span>
                <span>· HTTP: <strong>{item.httpStatus || '—'}</strong></span>
                <span>· תגובה: <strong>{item.latencyMs ? `${item.latencyMs}ms` : '—'}</strong></span>
                <span>· 4 מאקרו: <strong>{item.schemaValid ? '✔ מלא' : '✖ חסר'}</strong></span>
                {checkpointMap.get(item.id) && (
                  <span>
                    · Worker: <strong>{checkpointMap.get(item.id)?.runnerHost || 'db'}</strong> (סבב{' '}
                    {checkpointMap.get(item.id)?.cycleCount ?? 0} · דולגו{' '}
                    {(checkpointMap.get(item.id)?.lastSkippedCount ?? 0).toLocaleString('he-IL')})
                  </span>
                )}
              </div>

              {/* תצוגת דגימה אמיתית שחולצה */}
              {item.sampleItem ? (
                <div
                  style={{
                    padding: '8px 10px',
                    borderRadius: 16,
                    background: 'var(--fill-1)',
                    border: '1px solid var(--line-2)',
                    fontSize: 12.5,
                  }}
                >
                  <div style={{ fontWeight: 700, color: 'var(--text-primary)' }}>
                    דגימה מאומתת מהאתר: {item.sampleItem.name}
                  </div>
                  <div className="num-mono" style={{ color: 'var(--text-secondary)', marginTop: 2 }}>
                    ל-100 גרם: {item.sampleItem.calories} קק״ל · חלבון {item.sampleItem.protein}ג׳ ·
                    פחמימות {item.sampleItem.carbs}ג׳ · שומן {item.sampleItem.fat}ג׳
                  </div>
                </div>
              ) : null}

              {/* אבחון שגיאה אם נשבר */}
              {item.errorDiagnosis ? (
                <div
                  style={{
                    padding: '8px 10px',
                    borderRadius: 16,
                    background:
                      item.status === 'broken'
                        ? 'rgba(255, 94, 126, 0.1)'
                        : 'rgba(250, 204, 21, 0.08)',
                    border:
                      item.status === 'broken'
                        ? '1px solid rgba(255, 94, 126, 0.35)'
                        : '1px solid rgba(250, 204, 21, 0.3)',
                    fontSize: 12.5,
                    color: item.status === 'broken' ? '#ff9db1' : 'var(--warn-text)',
                    display: 'flex',
                    gap: 6,
                    alignItems: 'flex-start',
                  }}
                >
                  <Wrench size={13} style={{ flexShrink: 0, marginTop: 2 }} />
                  <span>{item.errorDiagnosis}</span>
                </div>
              ) : null}

              {/* כפתורי פעולה לכל סקרייפר */}
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 'auto' }}>
                <button
                  type="button"
                  disabled={Boolean(busyAction)}
                  onClick={() => handleCheckOne(item.id)}
                  className="btn-surface"
                  style={{
                    padding: '6px 10px',
                    fontSize: 12.5,
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 5,
                    cursor: 'pointer',
                  }}
                >
                  {isCheckingThis ? (
                    <Loader2 size={12} className="spot-spinner" />
                  ) : (
                    <RefreshCw size={12} />
                  )}
                  <span>בדוק עכשיו</span>
                </button>

                <button
                  type="button"
                  disabled={Boolean(busyAction)}
                  onClick={() => handleSyncOne(item.id)}
                  className="btn-surface"
                  style={{
                    padding: '6px 10px',
                    fontSize: 12.5,
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 5,
                    cursor: 'pointer',
                  }}
                >
                  {isSyncingThis ? (
                    <Loader2 size={12} className="spot-spinner" />
                  ) : (
                    <Database size={12} />
                  )}
                  <span>סנכרן אתר זה</span>
                </button>

                <button
                  type="button"
                  onClick={() =>
                    setTestOpenId((cur) => (cur === item.id ? null : item.id))
                  }
                  className="btn-surface"
                  style={{
                    padding: '6px 10px',
                    fontSize: 12.5,
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 5,
                    cursor: 'pointer',
                  }}
                >
                  <Search size={12} />
                  <span>בדיקת שליפה חיה</span>
                </button>

                <button
                  type="button"
                  disabled={Boolean(busyAction)}
                  onClick={() => handleDisableSourceImages(item.id, item.name)}
                  className="btn-surface"
                  title="Kill Switch — הסרת תמונות מאתר זה בלבד"
                  style={{
                    padding: '6px 10px',
                    fontSize: 12,
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 4,
                    cursor: 'pointer',
                    color: 'var(--text-muted)',
                  }}
                >
                  {busyAction === `disable_img:${item.id}` ? (
                    <Loader2 size={11} className="spot-spinner" />
                  ) : (
                    <ShieldOff size={11} />
                  )}
                  <span>השבת תמונות</span>
                </button>
              </div>

              {/* מיני טסטר חי לסקרייפר */}
              {testOpenId === item.id && (
                <div
                  style={{
                    marginTop: 4,
                    padding: 10,
                    borderRadius: 16,
                    background: 'var(--surface-2)',
                    border: '1px solid var(--line)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 8,
                  }}
                >
                  <div style={{ display: 'flex', gap: 6 }}>
                    <input
                      type="text"
                      value={testQuery}
                      onChange={(e) => setTestQuery(e.currentTarget.value)}
                      placeholder="הזן מאכל לבדיקה (למשל קוטג׳, חזה עוף)..."
                      style={{
                        flex: 1,
                        fontSize: 13,
                        padding: '6px 8px',
                        borderRadius: 16,
                        border: '1px solid var(--line)',
                        background: 'var(--card)',
                        color: 'var(--text-primary)',
                      }}
                    />
                    <button
                      type="button"
                      disabled={testingId === item.id}
                      onClick={() => handleRunTestSearch(item.id)}
                      className="btn-volt"
                      style={{ padding: '6px 12px', fontSize: 12.5, cursor: 'pointer' }}
                    >
                      {testingId === item.id ? 'שולף...' : 'הרץ'}
                    </button>
                  </div>
                  {(testResults[item.id] || []).length > 0 && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 4, maxHeight: 150, overflowY: 'auto' }}>
                      {testResults[item.id].map((tr) => (
                        <div
                          key={tr.id}
                          style={{
                            fontSize: 13,
                            padding: '5px 8px',
                            borderRadius: 6,
                            background: 'var(--card)',
                            display: 'flex',
                            justifyContent: 'space-between',
                            gap: 8,
                          }}
                        >
                          <span style={{ fontWeight: 700 }}>{tr.name}</span>
                          <span className="num-mono" style={{ color: 'var(--text-secondary)' }}>
                            {tr.per100g.calories} קק״ל · ח {tr.per100g.protein} · פ {tr.per100g.carbs} · ש {tr.per100g.fat}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>

      {/* ציר זמן בדיקות אחרונות */}
      {report?.history && report.history.length > 0 && (
        <div className="pro-card" style={{ padding: 16 }}>
          <div style={{ fontSize: 13, fontWeight: 800, marginBottom: 10 }}>
            היסטוריית בדיקות אוטומטיות וידניות אחרונות
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
            {report.history.slice(0, 8).map((h, i) => (
              <div
                key={`${h.checkedAt}-${i}`}
                className="num-mono"
                style={{
                  fontSize: 13,
                  padding: '6px 10px',
                  borderRadius: 16,
                  background: 'var(--surface-2)',
                  border:
                    h.broken > 0
                      ? '1px solid rgba(255, 94, 126, 0.45)'
                      : '1px solid var(--line)',
                }}
              >
                {formatHeDateTime(h.checkedAt)} ·{' '}
                <strong>
                  {h.trigger === 'auto'
                    ? 'אוטומטי'
                    : h.trigger === 'cron'
                      ? 'Cron'
                      : 'ידני'}
                </strong>{' '}
                ·{' '}
                <span style={{ color: 'var(--ok-text)' }}>✔ {h.healthy}</span>{' '}
                {h.broken > 0 && (
                  <span style={{ color: '#ff6b8b' }}>· ✖ {h.broken} שבור</span>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
