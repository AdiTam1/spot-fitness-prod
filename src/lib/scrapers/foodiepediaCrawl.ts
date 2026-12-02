/**
 * Low-rate, resumable crawl of foodiepedia.co.il product pages.
 * Pure orchestration: network + clock + sleep are injected, so it is unit-tested without the network.
 * Runs ONLY from `scripts/scrape-foodiepedia.ts` (the owner's local machine) — never from Vercel.
 */
import type { FoodCatalogItem } from '@/types/nutrition';
import { parseXmlSitemapEntries } from './catalogHash';
import { foodiepediaBarcodeFromUrl, isFoodiepediaProductUrl, parseFoodiepediaProduct, type FoodCatalogDetails, type FoodiepediaPartial, type FoodiepediaRejected } from './foodiepediaParser';

/** Hard floor: never faster than one request per 3 s, whatever the caller passes. */
export const FOODIEPEDIA_MIN_DELAY_MS = 3000;
export const FOODIEPEDIA_DEFAULT_RECHECK_DAYS = 90;

export type FoodiepediaVisitResult = 'item' | 'no_nutrition' | 'invalid' | 'partial' | 'gone';

export interface FoodiepediaState {
  version: 1;
  visited: Record<string, { at: string; result: FoodiepediaVisitResult; reason?: string }>;
}

export const emptyFoodiepediaState = (): FoodiepediaState => ({ version: 1, visited: {} });

export type FoodiepediaStopReason = 'done' | 'blocked' | 'server_error' | 'network_error' | 'max_requests' | 'deadline';

export interface FoodiepediaCrawlSummary {
  stopReason: FoodiepediaStopReason;
  requests: number;
  items: number;
  noNutrition: number;
  invalid: number;
  partial: number;
  gone: number;
  pendingAfter: number;
  lastStatus?: number;
  /** Set with stopReason 'network_error' (timeout, TLS, DNS ...). */
  error?: string;
}

export interface FoodiepediaCrawlOptions {
  sitemapXml: string;
  state: FoodiepediaState;
  fetchPage: (url: string) => Promise<{ status: number; text: string }>;
  onItem: (item: FoodCatalogItem, details: FoodCatalogDetails) => void | Promise<void>;
  /** Pages with an unusable nutrition block — kept for manual admin review, never silently dropped. */
  /** Calories-only pages (no protein/carbs/fat): kept as barcode identities, never queued for review. */
  onPartial?: (partial: FoodiepediaPartial) => void | Promise<void>;
  onRejected?: (rejected: FoodiepediaRejected) => void | Promise<void>;
  /** Called every `checkpointEvery` requests and at the end — persist `state` here. */
  onCheckpoint?: (state: FoodiepediaState) => void | Promise<void>;
  delayMs?: number;
  maxRequests?: number;
  deadlineMs?: number;
  recheckDays?: number;
  checkpointEvery?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export function selectPendingFoodiepediaUrls(
  sitemapXml: string,
  state: FoodiepediaState,
  nowMs: number,
  recheckDays = FOODIEPEDIA_DEFAULT_RECHECK_DAYS
): string[] {
  const maxAge = recheckDays * 86_400_000;
  const pending = parseXmlSitemapEntries(sitemapXml)
    .map((e) => e.url)
    .filter(isFoodiepediaProductUrl)
    .filter((url) => {
      const v = state.visited[url];
      if (!v) return true;
      const age = nowMs - Date.parse(v.at);
      return !(Number.isFinite(age) && age < maxAge);
    });
  // The sitemap is sorted by barcode, so foreign imports (short barcodes, usually calories-only) come first.
  // Israeli products (729...) are what users scan here: crawl them first. Order inside each group is kept.
  const israeli = (u: string) => (foodiepediaBarcodeFromUrl(u) ?? '').startsWith('729');
  return [...pending.filter(israeli), ...pending.filter((u) => !israeli(u))];
}

export async function runFoodiepediaCrawl(opts: FoodiepediaCrawlOptions): Promise<FoodiepediaCrawlSummary> {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const delay = Math.max(opts.delayMs ?? FOODIEPEDIA_MIN_DELAY_MS, 0);
  const checkpointEvery = Math.max(1, opts.checkpointEvery ?? 25);
  const pending = selectPendingFoodiepediaUrls(opts.sitemapXml, opts.state, now(), opts.recheckDays);

  const s: FoodiepediaCrawlSummary = {
    stopReason: 'done',
    requests: 0,
    items: 0,
    noNutrition: 0,
    invalid: 0,
    partial: 0,
    gone: 0,
    pendingAfter: pending.length,
  };

  let idx = 0;
  for (; idx < pending.length; idx++) {
    if (opts.maxRequests !== undefined && s.requests >= opts.maxRequests) {
      s.stopReason = 'max_requests';
      break;
    }
    if (opts.deadlineMs !== undefined && now() >= opts.deadlineMs) {
      s.stopReason = 'deadline';
      break;
    }
    if (s.requests > 0 && delay > 0) await sleep(delay);

    const url = pending[idx];
    // Sitemap URLs are raw Hebrew; send them percent-encoded.
    let res: { status: number; text: string };
    try {
      res = await opts.fetchPage(encodeURI(decodeURI(url)));
    } catch (err) {
      // Timeout / TLS / DNS: stop cleanly (progress is saved below), no retry. Re-run later to resume.
      s.requests++;
      s.stopReason = 'network_error';
      s.error = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
      break;
    }
    s.requests++;
    s.lastStatus = res.status;

    // Any block / throttle / server trouble: stop at once, no retries, no hammering.
    if (res.status === 403 || res.status === 429) {
      s.stopReason = 'blocked';
      break;
    }
    if (res.status >= 500) {
      s.stopReason = 'server_error';
      break;
    }

    const at = new Date(now()).toISOString();
    if (res.status === 404 || res.status === 410) {
      opts.state.visited[url] = { at, result: 'gone' };
      s.gone++;
    } else if (res.status >= 200 && res.status < 300) {
      const out = parseFoodiepediaProduct(res.text, url);
      if (out.kind === 'item') {
        await opts.onItem(out.item, out.details);
        opts.state.visited[url] = { at, result: 'item' };
        s.items++;
      } else if (out.kind === 'partial') {
        await opts.onPartial?.(out);
        opts.state.visited[url] = { at, result: 'partial' };
        s.partial++;
      } else if (out.kind === 'invalid') {
        await opts.onRejected?.(out);
        opts.state.visited[url] = { at, result: 'invalid', reason: out.reason };
        s.invalid++;
      } else {
        opts.state.visited[url] = { at, result: 'no_nutrition' };
        s.noNutrition++;
      }
    } else {
      // Unexpected 3xx/4xx: do not record as visited, stop to be safe.
      s.stopReason = 'server_error';
      break;
    }

    if (s.requests % checkpointEvery === 0) await opts.onCheckpoint?.(opts.state);
  }

  s.pendingAfter = Math.max(0, pending.length - idx);
  await opts.onCheckpoint?.(opts.state);
  return s;
}
