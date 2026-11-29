import type { ScraperCheckpointSummary, ScraperSkipReason } from '@/types/nutrition';

/** Hosts that identify the nightly off-Vercel worker (see docs/HETZNER_WORKER_COOLIFY.md). */
export const NIGHTLY_WORKER_HOST_PATTERN = /^hetzner-worker/i;
/** The nightly job should run every ~24h; allow 12h of slack before warning. */
export const WORKER_STALE_AFTER_MS = 36 * 3600_000;

export type WorkerHealthLevel = 'ok' | 'warn' | 'error';
export type WorkerSourceState = 'ok' | 'expected_block' | 'error' | 'never_ran';

export interface WorkerSourceHealth {
  sourceId: string;
  state: WorkerSourceState;
  lastRunAt: string | null;
  runnerHost: string | null;
  message?: string;
}

export interface WorkerHealthSummary {
  level: WorkerHealthLevel;
  /** Latest checkpoint write by the nightly worker host, if it ever ran. */
  lastWorkerRunAt: string | null;
  /** Hours since that run (null if never). */
  hoursSinceWorkerRun: number | null;
  workerStale: boolean;
  neverRan: boolean;
  sources: WorkerSourceHealth[];
  errorSources: WorkerSourceHealth[];
  expectedBlockedSources: WorkerSourceHealth[];
}

/** A Shufersal "foreign IP" block is expected from a Hetzner (DE) server and is informational only. */
export function isExpectedBlockCheckpoint(cp: Pick<ScraperCheckpointSummary, 'sourceId' | 'lastError'>): boolean {
  return cp.sourceId === 'shufersal' && Boolean(cp.lastError && cp.lastError.includes('חסום'));
}

export function evaluateWorkerHealth(
  checkpoints: readonly ScraperCheckpointSummary[],
  expectedSourceIds: readonly string[],
  nowMs: number = Date.now()
): WorkerHealthSummary {
  const byId = new Map(checkpoints.map((c) => [c.sourceId, c] as const));

  const sources: WorkerSourceHealth[] = expectedSourceIds.map((sourceId) => {
    const cp = byId.get(sourceId);
    if (!cp || !cp.lastRunAt) {
      return { sourceId, state: 'never_ran', lastRunAt: null, runnerHost: null };
    }
    const base = { sourceId, lastRunAt: cp.lastRunAt, runnerHost: cp.runnerHost ?? null };
    if (isExpectedBlockCheckpoint(cp)) {
      return { ...base, state: 'expected_block', message: cp.lastError || undefined };
    }
    if (cp.status === 'error') {
      return { ...base, state: 'error', message: cp.lastError || 'שגיאה לא מוגדרת' };
    }
    return { ...base, state: 'ok' };
  });

  let lastWorkerMs = NaN;
  for (const cp of checkpoints) {
    if (!cp.runnerHost || !NIGHTLY_WORKER_HOST_PATTERN.test(cp.runnerHost) || !cp.lastRunAt) continue;
    const ms = Date.parse(cp.lastRunAt);
    if (Number.isFinite(ms) && (!Number.isFinite(lastWorkerMs) || ms > lastWorkerMs)) lastWorkerMs = ms;
  }
  const neverRan = !Number.isFinite(lastWorkerMs);
  const hoursSince = neverRan ? null : Math.max(0, (nowMs - lastWorkerMs) / 3600_000);
  const workerStale = neverRan || nowMs - lastWorkerMs > WORKER_STALE_AFTER_MS;

  const errorSources = sources.filter((s) => s.state === 'error');
  const expectedBlockedSources = sources.filter((s) => s.state === 'expected_block');
  const level: WorkerHealthLevel =
    errorSources.length > 0 ? 'error' : workerStale ? 'warn' : 'ok';

  return {
    level,
    lastWorkerRunAt: neverRan ? null : new Date(lastWorkerMs).toISOString(),
    hoursSinceWorkerRun: hoursSince,
    workerStale,
    neverRan,
    sources,
    errorSources,
    expectedBlockedSources,
  };
}

/**
 * Picks the diagnostics reason for a failed sync step: WAF block, plain network/HTTP failure, or parse failure.
 * (Previously every `pageRes.error` was labelled "parse error", which mislabelled e.g. "HTTP 503".)
 */
export function classifyStepFailureReason(input: {
  blocked?: boolean;
  error?: string;
  runError?: string;
}): ScraperSkipReason {
  if (input.blocked) return 'waf_blocked';
  const msg = input.error || input.runError || '';
  if (!msg) return 'http_error';
  if (input.runError && !input.error) return 'http_error';
  return /HTTP\s*\d{3}|timeout|timed out|ECONN|ENOTFOUND|EAI_AGAIN|fetch failed|network/i.test(msg)
    ? 'http_error'
    : 'parse_error';
}
