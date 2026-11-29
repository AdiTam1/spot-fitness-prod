/**
 * Payload-size helpers for the admin scrapers API (Vercel Fast Origin Transfer).
 * Next.js route files may only export HTTP handlers, so the pure logic lives here and is unit-tested.
 */

export type IncludeReportMode = boolean | 'when_done' | undefined;

/**
 * Whether a batch response should carry the full scraper report (~14 KB, re-read from the DB).
 * `false` = never (workers). `'when_done'` = only on the last batch of a client loop: the admin UI ignores the
 * intermediate reports, so this saves one report per batch (up to 120 sync + 250 image batches per loop).
 * Anything else (default) = always, as before.
 */
export function wantsReport(mode: IncludeReportMode, isLastBatch: boolean): boolean {
  if (mode === false) return false;
  if (mode === 'when_done') return isLastBatch;
  return true;
}

/** The catalog loop stops (client side) on exactly this condition. */
export function isLastCatalogBatch(res: {
  allSourcesDone: boolean;
  remainingSourcesCount: number;
  steps: readonly unknown[];
}): boolean {
  return res.allSourcesDone || res.remainingSourcesCount === 0 || res.steps.length === 0;
}

/** The image loop stops (client side) on exactly this condition. */
export function isLastImageBatch(res: {
  ok: boolean;
  processed: number;
  remainingPending?: number;
}): boolean {
  return !res.ok || res.processed === 0 || (res.remainingPending ?? 0) === 0;
}

/** Parses `?include=diagnostics,preview` (optional heavy parts of the dashboard GET). */
export function parseIncludeParam(raw: string | null): Set<string> {
  return new Set(
    (raw || '')
      .split(',')
      .map((v) => v.trim())
      .filter(Boolean)
  );
}
