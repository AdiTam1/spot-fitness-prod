/**
 * Low-rate, resumable crawl of foodiepedia.co.il product pages.
 * Pure orchestration: network + clock + sleep are injected, so it is unit-tested without the network.
 * Runs ONLY from `scripts/scrape-foodiepedia.ts` (the owner's local machine) — never from Vercel.
 */
import type { FoodCatalogItem } from '@/types/nutrition';
import { parseXmlSitemapEntries } from './catalogHash';
import { foodiepediaBarcodeFromUrl, isFoodiepediaProductUrl, parseFoodiepediaProduct, type FoodCatalogDetails, type FoodiepediaPartial, type FoodiepediaRejected } from './foodiepediaParser';
import { isFoodiepediaEncyclopediaUrl, parseFoodiepediaEncyclopediaPage, type FoodiepediaCrawlMode } from './foodiepediaEncyclopedia';

/** Hard floor: never faster than one request per 3 s, whatever the caller passes. */
export const FOODIEPEDIA_MIN_DELAY_MS = 3000;
export const FOODIEPEDIA_DEFAULT_RECHECK_DAYS = 90;
/** A page that timed out is skipped for a week (the site may be rendering it slowly or have a bug there). */
export const FOODIEPEDIA_TIMEOUT_RECHECK_DAYS = 7;
/** The CLI stops only after this many timeouts / HTTP 500s in a row (the site is then clearly down). */
export const FOODIEPEDIA_DEFAULT_STOP_AFTER_TIMEOUTS = 500;
/** Extra wait before the next page after consecutive timeouts doubles each time, up to this cap. */
export const FOODIEPEDIA_TIMEOUT_BACKOFF_CAP_MS = 60_000;

export type FoodiepediaVisitResult = 'item' | 'no_nutrition' | 'invalid' | 'partial' | 'gone' | 'timeout' | 'http_error' | 'parse_error';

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
  timeouts: number;
  /** Pages that answered HTTP 500 (a bug on that page): skipped like timeouts. */
  httpErrors: number;
  /** Pages whose HTML made the parser throw: recorded and skipped, so one odd page can never crash or loop the run. */
  parseErrors: number;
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
  /** 'encyclopedia' = /product/<slug>/ nutrition pages (the real data); 'prices' = /מחירים/ price pages. Library default 'prices'; the CLI defaults to 'encyclopedia'. */
  mode?: FoodiepediaCrawlMode;
  delayMs?: number;
  /** Visit only N pages spread evenly over the whole pending list (an unbiased estimate of the hit rate). */
  sample?: number;
  /** Stop after this many timeouts in a row. 0 (library default) = never stop, slow down instead. The CLI uses 500. */
  maxConsecutiveTimeouts?: number;
  /**
   * Internet check, called after every 3rd timeout in a row. If it returns false the timeouts were our own
   * connection (not slow pages): they are un-recorded (retried next run) and the crawl stops with 'network_error'.
   */
  checkConnection?: () => Promise<boolean>;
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
  recheckDays = FOODIEPEDIA_DEFAULT_RECHECK_DAYS,
  mode: FoodiepediaCrawlMode = 'prices'
): string[] {
  const maxAge = recheckDays * 86_400_000;
  const BACKSTOP_MS = 365 * 86_400_000;
  const pending = parseXmlSitemapEntries(sitemapXml)
    .filter((e) => (mode === 'encyclopedia' ? isFoodiepediaEncyclopediaUrl(e.url) : isFoodiepediaProductUrl(e.url)))
    .filter((e) => {
      const v = opts_visited(state, e.url);
      if (!v) return true;
      const visitedAt = Date.parse(v.at);
      const age = nowMs - visitedAt;
      if (v.result === 'timeout' || v.result === 'http_error') {
        return !(Number.isFinite(age) && age < FOODIEPEDIA_TIMEOUT_RECHECK_DAYS * 86_400_000);
      }
      if (mode === 'encyclopedia') {
        // The sitemap carries a real per-page lastmod: update only pages that changed since we visited them
        // (plus a yearly backstop). A re-run after months then fetches a few hundred pages, not all of them.
        const changed = e.lastmod ? Date.parse(e.lastmod) > visitedAt : false;
        return changed || !(Number.isFinite(age) && age < BACKSTOP_MS);
      }
      return !(Number.isFinite(age) && age < maxAge);
    })
    .map((e) => e.url);
  // Encyclopedia pages have no barcode: keep the sitemap order.
  if (mode === 'encyclopedia') return pending;
  // The sitemap is sorted by barcode, so foreign imports (short barcodes, usually calories-only) come first.
  // Israeli products (729...) are what users scan here: crawl them first. Order inside each group is kept.
  const israeli = (u: string) => (foodiepediaBarcodeFromUrl(u) ?? '').startsWith('729');
  return [...pending.filter(israeli), ...pending.filter((u) => !israeli(u))];
}

const opts_visited = (state: FoodiepediaState, url: string) => state.visited[url];

function isTimeoutError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const cause = (err as { cause?: { code?: string } }).cause;
  return (
    err.name === 'TimeoutError' ||
    err.name === 'AbortError' ||
    /TIMEOUT/i.test(String(cause?.code ?? ''))
  );
}

/** N indexes spread evenly over [0, total). */
export function evenlySpaced<T>(list: T[], n: number): T[] {
  if (n <= 0 || n >= list.length) return list;
  return Array.from({ length: n }, (_, i) => list[Math.floor((i * list.length) / n)]);
}

export async function runFoodiepediaCrawl(opts: FoodiepediaCrawlOptions): Promise<FoodiepediaCrawlSummary> {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const delay = Math.max(opts.delayMs ?? FOODIEPEDIA_MIN_DELAY_MS, 0);
  const checkpointEvery = Math.max(1, opts.checkpointEvery ?? 25);
  const allPending = selectPendingFoodiepediaUrls(opts.sitemapXml, opts.state, now(), opts.recheckDays, opts.mode);
  const pending = opts.sample ? evenlySpaced(allPending, opts.sample) : allPending;

  const s: FoodiepediaCrawlSummary = {
    stopReason: 'done',
    requests: 0,
    items: 0,
    noNutrition: 0,
    invalid: 0,
    partial: 0,
    gone: 0,
    timeouts: 0,
    httpErrors: 0,
    parseErrors: 0,
    pendingAfter: allPending.length,
  };

  let idx = 0;
  let consecutiveTimeouts = 0;
  let recentTimeoutUrls: string[] = [];
  for (; idx < pending.length; idx++) {
    if (opts.maxRequests !== undefined && s.requests >= opts.maxRequests) {
      s.stopReason = 'max_requests';
      break;
    }
    if (opts.deadlineMs !== undefined && now() >= opts.deadlineMs) {
      s.stopReason = 'deadline';
      break;
    }
    if (s.requests > 0 && delay > 0) {
      // After timeouts the server is struggling: wait longer (2x, 4x, ... capped), reset by the next good page.
      const backoff = consecutiveTimeouts > 0 ? Math.min(FOODIEPEDIA_TIMEOUT_BACKOFF_CAP_MS, delay * 2 ** consecutiveTimeouts) : 0;
      await sleep(delay + backoff);
    }

    const url = pending[idx];
    // Sitemap URLs are raw Hebrew; send them percent-encoded.
    let res: { status: number; text: string };
    try {
      res = await opts.fetchPage(encodeURI(decodeURI(url)));
    } catch (err) {
      s.requests++;
      s.error = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
      if (isTimeoutError(err)) {
        // This page hangs (also in a normal browser, per the owner). Skip it, never retry it right away.
        opts.state.visited[url] = { at: new Date(now()).toISOString(), result: 'timeout' };
        s.timeouts++;
        consecutiveTimeouts++;
        recentTimeoutUrls.push(url);
        if (opts.checkConnection && consecutiveTimeouts % 3 === 0 && !(await opts.checkConnection())) {
          // No internet: these pages did nothing wrong. Forget them so the next run retries them.
          for (const u of recentTimeoutUrls) delete opts.state.visited[u];
          s.timeouts -= recentTimeoutUrls.length;
          s.error = 'No internet connection (connectivity check failed)';
          s.stopReason = 'network_error';
          break;
        }
        if (opts.maxConsecutiveTimeouts && consecutiveTimeouts >= opts.maxConsecutiveTimeouts) {
          s.stopReason = 'network_error';
          idx++; // this page is recorded, it is no longer pending
          break;
        }
        continue;
      }
      // TLS / DNS / connection reset: stop cleanly (progress is saved below), no retry.
      s.stopReason = 'network_error';
      break;
    }
    s.requests++;
    s.lastStatus = res.status;

    // Any block / throttle / server trouble: stop at once, no retries, no hammering.
    if (res.status === 403 || res.status === 429) {
      s.stopReason = 'blocked';
      break;
    }
    if (res.status === 500) {
      // Application error on this page (like the pages that hang): skip it, slow down, keep going.
      opts.state.visited[url] = { at: new Date(now()).toISOString(), result: 'http_error', reason: 'HTTP 500' };
      s.httpErrors++;
      consecutiveTimeouts++;
      recentTimeoutUrls = []; // the server answered, so our internet works
      if (opts.maxConsecutiveTimeouts && consecutiveTimeouts >= opts.maxConsecutiveTimeouts) {
        s.stopReason = 'server_error';
        idx++;
        break;
      }
      continue;
    }
    if (res.status >= 500) {
      // 502/503/504 etc.: the server is overloaded or down — stop, do not keep asking.
      s.stopReason = 'server_error';
      break;
    }
    consecutiveTimeouts = 0;
    recentTimeoutUrls = [];

    const at = new Date(now()).toISOString();
    if (res.status === 404 || res.status === 410) {
      opts.state.visited[url] = { at, result: 'gone' };
      s.gone++;
    } else if (res.status >= 200 && res.status < 300) {
      let out: ReturnType<typeof parseFoodiepediaProduct> | undefined;
      try {
        out = opts.mode === 'encyclopedia' ? parseFoodiepediaEncyclopediaPage(res.text, url) : parseFoodiepediaProduct(res.text, url);
      } catch (err) {
        opts.state.visited[url] = { at, result: 'parse_error', reason: err instanceof Error ? err.message.slice(0, 120) : 'parser threw' };
        s.parseErrors++;
      }
      if (!out) {
        // recorded above
      } else if (out.kind === 'item') {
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

  const recorded = s.items + s.noNutrition + s.invalid + s.partial + s.gone + s.timeouts + s.httpErrors + s.parseErrors;
  s.pendingAfter = Math.max(0, allPending.length - recorded);
  await opts.onCheckpoint?.(opts.state);
  return s;
}
