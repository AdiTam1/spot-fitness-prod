/**
 * Local, low-rate pull of Foodiepedia nutrition data (owner-approved, personal use).
 *
 * Run it on YOUR computer (home IP), never on Vercel / the worker:
 *   npm run scrape:foodiepedia -- --max-minutes=120
 *
 * Output (git-ignored, under .data/foodiepedia/):
 *   items.jsonl   one {item, details} per line (append-only; dedupe by item.id when importing)
 *   rejected.jsonl  pages with an unusable nutrition block (for the admin review queue)
 *   state.json    visited URLs (resumable; pages are re-checked only after --recheck-days)
 *   sitemap.xml   cached sitemap (refetched after 24 h)
 *
 * Safety: >= 3 s between requests, no concurrency, no retries, stops on the first 403/429/5xx.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  FOODIEPEDIA_DEFAULT_RECHECK_DAYS,
  FOODIEPEDIA_MIN_DELAY_MS,
  emptyFoodiepediaState,
  runFoodiepediaCrawl,
  type FoodiepediaState,
} from '../src/lib/scrapers/foodiepediaCrawl';
import { FOODIEPEDIA_SITEMAP_URL } from '../src/lib/scrapers/foodiepediaParser';

const arg = (name: string, fallback?: string) =>
  process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;

const outDir = path.resolve(arg('out', '.data/foodiepedia')!);
const delayMs = Math.max(Number(arg('delay-ms', '4000')) || 4000, FOODIEPEDIA_MIN_DELAY_MS);
const maxRequests = arg('max') ? Number(arg('max')) : undefined;
const maxMinutes = arg('max-minutes') ? Number(arg('max-minutes')) : undefined;
const recheckDays = Number(arg('recheck-days', String(FOODIEPEDIA_DEFAULT_RECHECK_DAYS)));
// Honest, identifiable UA by default; override only if the owner tells you to.
const userAgent = arg('ua', 'SpotFitnessCatalog/1.0 (owner-approved personal pull)')!;

const headers = { 'User-Agent': userAgent, 'Accept-Language': 'he-IL,he;q=0.9', Accept: 'text/html,application/xml' };

async function get(url: string) {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(20_000) });
  return { status: res.status, text: await res.text() };
}

async function main() {
  fs.mkdirSync(outDir, { recursive: true });
  const statePath = path.join(outDir, 'state.json');
  const itemsPath = path.join(outDir, 'items.jsonl');
  const rejectedPath = path.join(outDir, 'rejected.jsonl');
  const sitemapPath = path.join(outDir, 'sitemap.xml');

  let sitemapXml = '';
  try {
    if (Date.now() - fs.statSync(sitemapPath).mtimeMs < 86_400_000) sitemapXml = fs.readFileSync(sitemapPath, 'utf8');
  } catch {
    /* no cache */
  }
  if (!sitemapXml) {
    const r = await get(FOODIEPEDIA_SITEMAP_URL);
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

  const summary = await runFoodiepediaCrawl({
    sitemapXml,
    state,
    fetchPage: get,
    delayMs,
    maxRequests,
    deadlineMs: maxMinutes ? Date.now() + maxMinutes * 60_000 : undefined,
    recheckDays,
    onItem: (item, details) => fs.appendFileSync(itemsPath, JSON.stringify({ item, details }) + '\n'),
    onRejected: (r) => fs.appendFileSync(rejectedPath, JSON.stringify(r) + '\n'),
    onCheckpoint: (s) => {
      fs.writeFileSync(statePath + '.tmp', JSON.stringify(s));
      fs.renameSync(statePath + '.tmp', statePath);
    },
  });
  console.log(JSON.stringify(summary, null, 2));
  if (summary.stopReason === 'blocked' || summary.stopReason === 'server_error') process.exit(2);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
