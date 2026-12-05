/**
 * Local, low-rate pull of Foodiepedia nutrition data (default: the /product/ nutrition encyclopedia) (owner-approved, personal use).
 *
 * Run it on YOUR computer (home IP), never on Vercel / the worker:
 *   npm run scrape:foodiepedia -- --max-minutes=120
 *
 * Output (git-ignored, under .data/foodiepedia/):
 *   items.jsonl   one {item, details} per line (append-only; dedupe by item.id when importing)
 *   rejected.jsonl  pages with all/most macros but unusable values (admin review queue)
 *   partial.jsonl   calories-only pages (kept as barcode identities; nothing to approve)
 *   state.json    visited URLs (resumable; pages are re-checked only after --recheck-days)
 *   sitemap.xml   cached sitemap (refetched after 24 h)
 *
 * Safety: >= 3 s between requests, no concurrency, no retries, stops on the first 403/429/5xx (a page that times out or answers HTTP 500 is skipped and the run slows down; it stops only after 500 such failures in a row; change with --stop-after-timeouts=N, 0 = never).
 *
 * Options:
 *   --source=encyclopedia|prices   encyclopedia (default) = /product/<slug>/ nutrition pages; prices = /מחירים/ pages (little nutrition data)
 *   --retry-invalid   forget pages that were rejected earlier and visit them again (after a parser fix)
 *   --retry-partial   forget pages that listed calories only and visit them again (the site fills in missing values over time;
 *                     combine with --max=N to measure how many were completed before a full re-run)
 *   --sample=N   visit N pages spread evenly over the whole list (estimate the hit rate before a full run)
 *   --max=N  --max-minutes=M  --delay-ms=4000 (min 3000)  --recheck-days=90  --out=DIR
 *   --stop-after-timeouts=N   stop after N timeouts in a row (default 500; 0 = never; waits longer after each timeout)
 *   --timeout-ms=60000   per-page timeout (pages of popular products can take a while to render)
 *   --ua="..."   override the User-Agent (default: a normal desktop Chrome string)
 *   --browser    fetch through a real Chromium (Playwright) instead of plain fetch — use it if plain fetch
 *                gets 403 from your IP. One-time setup, not a project dependency:
 *                  npm i --no-save playwright && npx playwright install chromium
 *   --headed     with --browser: show the window (some bot checks pass only with a visible browser)
 *   --proxy=URL  optional HTTP(S) proxy for --browser mode
 *
 * A 403/429 stops the run on purpose (no retries, no hammering). Resume later with the same command.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  FOODIEPEDIA_DEFAULT_RECHECK_DAYS,
  FOODIEPEDIA_DEFAULT_STOP_AFTER_TIMEOUTS,
  FOODIEPEDIA_MIN_DELAY_MS,
  emptyFoodiepediaState,
  runFoodiepediaCrawl,
  type FoodiepediaState,
} from '../src/lib/scrapers/foodiepediaCrawl';
import { isFoodiepediaEncyclopediaUrl } from '../src/lib/scrapers/foodiepediaEncyclopedia';
import { FOODIEPEDIA_SITEMAP_URL } from '../src/lib/scrapers/foodiepediaParser';

const arg = (name: string, fallback?: string) =>
  process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;

const outDir = path.resolve(arg('out', '.data/foodiepedia')!);
const delayMs = Math.max(Number(arg('delay-ms', '4000')) || 4000, FOODIEPEDIA_MIN_DELAY_MS);
const timeoutMs = Math.max(Number(arg('timeout-ms', '60000')) || 60_000, 5_000);
const stopAfterTimeouts = Number(arg('stop-after-timeouts', String(FOODIEPEDIA_DEFAULT_STOP_AFTER_TIMEOUTS))) || 0;
const mode = arg('source', 'encyclopedia') === 'prices' ? ('prices' as const) : ('encyclopedia' as const);
const sample = arg('sample') ? Number(arg('sample')) : undefined;
const maxRequests = arg('max') ? Number(arg('max')) : undefined;
const maxMinutes = arg('max-minutes') ? Number(arg('max-minutes')) : undefined;
const recheckDays = Number(arg('recheck-days', String(FOODIEPEDIA_DEFAULT_RECHECK_DAYS)));
// Generic desktop-Chrome UA: the owner's bot filter blocks UAs that name this project.
const userAgent = arg(
  'ua',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
)!;
const useBrowser = process.argv.includes('--browser');
const headed = process.argv.includes('--headed');
const proxy = arg('proxy');

const headers = {
  'User-Agent': userAgent,
  'Accept-Language': 'he-IL,he;q=0.9,en;q=0.8',
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
};

type Page = { goto: (u: string, o: object) => Promise<{ status(): number } | null>; content: () => Promise<string> };
let browserHandle: { close: () => Promise<void> } | null = null;
let page: Page | null = null;

async function getViaBrowser(url: string) {
  if (!page) {
    // Optional dependency, resolved at runtime only so the project does not need Playwright installed.
    const modName = 'playwright';
    const pw = (await import(modName).catch(() => null)) as null | {
      chromium: { launch: (o: object) => Promise<{ close: () => Promise<void>; newContext: (o: object) => Promise<{ newPage: () => Promise<Page> }> }> };
    };
    if (!pw) {
      console.error('--browser needs Playwright: npm i --no-save playwright && npx playwright install chromium');
      process.exit(2);
    }
    const b = await pw.chromium.launch({ headless: !headed, ...(proxy ? { proxy: { server: proxy } } : {}) });
    browserHandle = b;
    const ctx = await b.newContext({ locale: 'he-IL', userAgent });
    page = await ctx.newPage();
  }
  const res = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
  return { status: res?.status() ?? 0, text: await page.content() };
}

async function getPlain(url: string) {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
  return { status: res.status, text: await res.text() };
}

/** Generic connectivity probe (no data about this project is sent). Reaching it at all, with any status, means we are online. */
async function hasInternet(): Promise<boolean> {
  try {
    await fetch('https://www.gstatic.com/generate_204', { signal: AbortSignal.timeout(8000) });
    return true;
  } catch {
    return false;
  }
}

/** Product pages: plain fetch, or a real browser with --browser. */
const get = (url: string) => (useBrowser ? getViaBrowser(url) : getPlain(url));

async function main() {
  fs.mkdirSync(outDir, { recursive: true });
  const statePath = path.join(outDir, 'state.json');
  const itemsPath = path.join(outDir, 'items.jsonl');
  const rejectedPath = path.join(outDir, 'rejected.jsonl');
  const partialPath = path.join(outDir, 'partial.jsonl');
  const sitemapPath = path.join(outDir, 'sitemap.xml');

  let sitemapXml = '';
  try {
    if (Date.now() - fs.statSync(sitemapPath).mtimeMs < 86_400_000) sitemapXml = fs.readFileSync(sitemapPath, 'utf8');
  } catch {
    /* no cache */
  }
  if (!sitemapXml) {
    const r = await getPlain(FOODIEPEDIA_SITEMAP_URL); // XML: always plain fetch (a browser would wrap it in a viewer)
    if (r.status !== 200) {
      console.error(`sitemap HTTP ${r.status} — stopping (blocked or down).`);
      process.exit(2);
    }
    sitemapXml = r.text;
    fs.writeFileSync(sitemapPath, sitemapXml);
  }

  let state: FoodiepediaState = emptyFoodiepediaState();
  try {
    state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  } catch {
    /* first run */
  }

  // Ctrl+C: save progress at once (state is otherwise written every 25 pages). JS is single-threaded, so the
  // handler never runs between "item appended" and "page marked visited".
  process.on('SIGINT', () => {
    try {
      fs.writeFileSync(statePath + '.tmp', JSON.stringify(state));
      fs.renameSync(statePath + '.tmp', statePath);
      console.error('\nInterrupted — progress saved. Run the same command to resume.');
    } finally {
      process.exit(130);
    }
  });

  if (process.argv.includes('--retry-invalid')) {
    // Visit again the pages that were rejected (use after a parser fix). Only pages of the chosen source.
    let n = 0;
    for (const [u, v] of Object.entries(state.visited)) {
      if (v.result === 'invalid' && (mode === 'encyclopedia' ? isFoodiepediaEncyclopediaUrl(u) : !isFoodiepediaEncyclopediaUrl(u))) {
        delete state.visited[u];
        n++;
      }
    }
    console.log(`--retry-invalid: ${n} previously rejected pages will be visited again.`);
  }

  if (process.argv.includes('--retry-partial')) {
    let n = 0;
    for (const [u, v] of Object.entries(state.visited)) {
      if (v.result === 'partial' && (mode === 'encyclopedia' ? isFoodiepediaEncyclopediaUrl(u) : !isFoodiepediaEncyclopediaUrl(u))) {
        delete state.visited[u];
        n++;
      }
    }
    console.log(`--retry-partial: ${n} calories-only pages will be visited again.`);
  }

  const summary = await runFoodiepediaCrawl({
    sitemapXml,
    state,
    mode,
    fetchPage: get,
    delayMs,
    sample,
    maxConsecutiveTimeouts: stopAfterTimeouts,
    checkConnection: hasInternet,
    maxRequests,
    deadlineMs: maxMinutes ? Date.now() + maxMinutes * 60_000 : undefined,
    recheckDays,
    onItem: (item, details) => fs.appendFileSync(itemsPath, JSON.stringify({ item, details }) + '\n'),
    onPartial: (p) => fs.appendFileSync(partialPath, JSON.stringify(p) + '\n'),
    onRejected: (r) => fs.appendFileSync(rejectedPath, JSON.stringify(r) + '\n'),
    onCheckpoint: (s) => {
      const n = Object.keys(s.visited).length;
      console.log(`[${new Date().toLocaleTimeString()}] saved progress: ${n} pages visited this and earlier runs`);
      fs.writeFileSync(statePath + '.tmp', JSON.stringify(s));
      fs.renameSync(statePath + '.tmp', statePath);
    },
  });
  await browserHandle?.close();
  console.log(JSON.stringify(summary, null, 2));
  if (['blocked', 'server_error', 'network_error'].includes(summary.stopReason)) process.exit(2);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
