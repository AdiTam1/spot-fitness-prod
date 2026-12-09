#!/usr/bin/env node
/**
 * SPOT FITNESS — Autonomous Catalog & R2 Image Sync Worker (Off-Vercel Runner)
 *
 * Designed primarily for Hetzner VPS (Coolify Scheduled Task / Docker with MALLOC_ARENA_MAX=2),
 * and portable to GitHub Actions or local CLI.
 *
 * Modes:
 *   --direct                     Runs sync logic in-process using compiled TypeScript worker (`build-worker/`)
 *                                against Supabase/Postgres + Cloudflare R2 directly (zero Vercel timeout).
 *   --api-url=https://...        Runs resumable batch HTTP loop against /api/admin/scrapers using CRON_SECRET.
 *
 * Flags:
 *   --source=fuder,tara          Limit to specific comma-separated source IDs
 *   --force                      Bypass Layer-1 30-day / lastmod pre-scrape skip
 *   --skip-catalog               Skip catalog scraping (run image/embedding queues only)
 *   --skip-images                Skip R2 WebP thumbnail sync
 *   --skip-embeddings            Skip Gemini embedding queue
 *   --max-rounds=60              Max checkpoint rounds across sources in one run
 *   --max-image-batches=160      Max batches of 30 images per run
 *   --max-embed-batches=40       Max batches of 80 embeddings per run
 *   --off-dump                   Weekly mode: import Israeli products from the Open Food Facts bulk export
 *                                (~14 GB gz streamed, niced; replaces the rate-limited OFF API crawl).
 *                                Extras: --max-minutes=150  --dry-run  --limit=N (stop after N Israeli products)
 *                                Pair the nightly task with SPOT_SKIP_OFF_API=1 to skip the OFF API step.
 *   --personal-embeddings        Embed every active trainee's saved meals and personal foods into the shared search cache
 *                                (semantic saved-meal search). Re-runs only embed new/changed texts.
 *                                Extras: --max-new=3000  --max-minutes=30  --dry-run (count what is missing)
 *   --repair-weight-history      One-off: put undated weigh-ins ("התחלה") back first and fix the current weight in
 *                                histories broken by the old MCP log_body. Run with --dry-run first.
 *   --embed-compare              Diagnostic, read-only: cosine similarity of words (repeat --text="...") and how real saved
 *                                meals rank for a query (repeat --query="..."; optional --trainee=<id>, default all active).
 *
 * Env (direct mode):
 *   SUPABASE_URL                 Public HTTPS URL (https://fitness-db.spot-base.com) — no /rest/v1 suffix
 *   SUPABASE_SERVICE_ROLE_KEY    Required (the worker writes to RLS-protected tables)
 *   CLOUDFLARE_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_CATALOG_BUCKET, NEXT_PUBLIC_R2_PUBLIC_URL
 *   GEMINI_API_KEY               Optional (embeddings)
 *   SPOT_RUNNER_HOST             Optional label written to scraper_sync_checkpoints.runner_host (default: hetzner-worker)
 *
 * Shufersal: probed first each run; if the IP is WAF-blocked it is skipped (checkpoint marked, retried next run)
 * and the rest of the cycle (13 sources, R2 images, embeddings) continues normally.
 */

import fs from 'node:fs';
import path from 'node:path';
import Module from 'node:module';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

function loadEnvFileIfPresent(filePath) {
  if (!fs.existsSync(filePath)) return;
  const content = fs.readFileSync(filePath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!process.env[key]) {
      process.env[key] = val;
    }
  }
}

function parseArgs(argv) {
  const opts = {
    direct: false,
    apiUrl: '',
    sources: [],
    force: false,
    skipCatalog: false,
    skipImages: false,
    skipEmbeddings: false,
    maxRounds: 60,
    maxImageBatches: 160,
    maxEmbedBatches: 40,
    offDump: false,
    personalEmbeddings: false,
    embedCompare: false,
    texts: [],
    queries: [],
    trainee: '',
    maxNew: 3000,
    maxMinutesSet: false,
    dryRun: false,
    maxMinutes: 150,
    limit: 0,
  };
  for (const arg of argv.slice(2)) {
    if (arg === '--direct') opts.direct = true;
    else if (arg === '--off-dump') opts.offDump = true;
    else if (arg === '--personal-embeddings') opts.personalEmbeddings = true;
    else if (arg === '--embed-compare') opts.embedCompare = true;
    else if (arg === '--repair-weight-history') opts.repairWeightHistory = true;
    else if (arg.startsWith('--text=')) opts.texts.push(arg.slice(7).trim());
    else if (arg.startsWith('--query=')) opts.queries.push(arg.slice(8).trim());
    else if (arg.startsWith('--trainee=')) opts.trainee = arg.slice(10).trim();
    else if (arg.startsWith('--max-new=')) opts.maxNew = Math.max(1, Number(arg.slice(10)) || 3000);
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg.startsWith('--max-minutes=')) {
      opts.maxMinutes = Math.max(1, Number(arg.slice(14)) || 150);
      opts.maxMinutesSet = true;
    }
    else if (arg.startsWith('--limit=')) opts.limit = Math.max(0, Number(arg.slice(8)) || 0);
    else if (arg === '--force') opts.force = true;
    else if (arg === '--skip-catalog') opts.skipCatalog = true;
    else if (arg === '--skip-images') opts.skipImages = true;
    else if (arg === '--skip-embeddings') opts.skipEmbeddings = true;
    else if (arg.startsWith('--api-url=')) opts.apiUrl = arg.slice(10).trim().replace(/\/+$/, '');
    else if (arg.startsWith('--source=')) {
      opts.sources = arg.slice(9).split(',').map((s) => s.trim()).filter(Boolean);
    } else if (arg.startsWith('--max-rounds=')) {
      opts.maxRounds = Math.max(1, Number(arg.slice(13)) || 60);
    } else if (arg.startsWith('--max-image-batches=')) {
      opts.maxImageBatches = Math.max(1, Number(arg.slice(20)) || 160);
    } else if (arg.startsWith('--max-embed-batches=')) {
      opts.maxEmbedBatches = Math.max(1, Number(arg.slice(20)) || 40);
    }
  }
  return opts;
}

function registerBuildWorkerAliasHook() {
  const buildRoot = path.join(REPO_ROOT, 'build-worker');
  const origResolveFilename = Module._resolveFilename;
  Module._resolveFilename = function patchedResolve(request, parent, isMain, options) {
    if (typeof request === 'string' && request.startsWith('@/')) {
      const mapped = path.join(buildRoot, request.slice(2));
      return origResolveFilename.call(this, mapped, parent, isMain, options);
    }
    return origResolveFilename.call(this, request, parent, isMain, options);
  };
}

function ensureWorkerCompiled() {
  const entryJs = path.join(REPO_ROOT, 'build-worker', 'workers', 'catalogSyncEntry.js');
  const offDumpJs = path.join(REPO_ROOT, 'build-worker', 'workers', 'offDumpEntry.js');
  const personalJs = path.join(REPO_ROOT, 'build-worker', 'workers', 'personalEmbeddingsEntry.js');
  const compareJs = path.join(REPO_ROOT, 'build-worker', 'workers', 'embedCompareEntry.js');
  const weightJs = path.join(REPO_ROOT, 'build-worker', 'workers', 'weightHistoryRepairEntry.js');
  if ([entryJs, offDumpJs, personalJs, compareJs, weightJs].every((f) => fs.existsSync(f))) return entryJs;

  console.log('[worker-boot] Compiling TypeScript worker via tsc -p tsconfig.worker.json...');
  const tscBin = path.join(
    REPO_ROOT,
    'node_modules',
    '.bin',
    process.platform === 'win32' ? 'tsc.cmd' : 'tsc'
  );
  execFileSync(tscBin, ['-p', 'tsconfig.worker.json'], {
    cwd: REPO_ROOT,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  return entryJs;
}

async function runHttpApiBatchLoop(opts) {
  const apiUrl = (opts.apiUrl || process.env.SPOT_WORKER_API_URL || '').replace(/\/+$/, '');
  const cronSecret = (process.env.CRON_SECRET || '').trim();
  if (!apiUrl || !cronSecret) {
    throw new Error('HTTP mode requires --api-url=... (or SPOT_WORKER_API_URL) and CRON_SECRET');
  }

  const endpoint = `${apiUrl}/api/admin/scrapers`;
  const callApi = async (payload) => {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${cronSecret}`,
      },
      body: JSON.stringify(payload),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}: ${json.error || 'Scraper endpoint failed'}`);
    }
    return json;
  };

  const totals = {
    catalogRounds: 0,
    inserted: 0,
    updated: 0,
    skipped: 0,
    imagesSynced: 0,
    imagesRecovered: 0,
    imagesFailed: 0,
    embedded: 0,
  };

  if (!opts.skipCatalog) {
    const cycleCutoffIso = opts.force
      ? new Date().toISOString()
      : new Date(Date.now() - 12 * 3600_000).toISOString();
    const skipSet = new Set();

    for (let round = 1; round <= opts.maxRounds; round++) {
      const step = await callApi({
        action: 'sync_catalog_step',
        sourceIds: opts.sources.length > 0 ? opts.sources : undefined,
        skipSourceIds: Array.from(skipSet),
        cycleCutoffIso,
        timeBudgetMs: 26_000,
        maxRequestsPerSource: 4,
        maxItemsPerSource: 100,
        force: opts.force && round === 1,
        includeReport: false,
        runnerHost: process.env.GITHUB_ACTIONS ? 'github-actions' : 'cli-http-worker',
      });
      totals.catalogRounds = round;
      totals.inserted += Number(step.insertedTotal || 0);
      totals.updated += Number(step.updatedTotal || 0);
      totals.skipped += Number(step.skippedTotal || 0);

      for (const blockedSid of Array.isArray(step.blockedOrErroredSourceIds)
        ? step.blockedOrErroredSourceIds
        : []) {
        if (blockedSid) skipSet.add(blockedSid);
      }

      console.log(
        `[http-worker] catalog round=${round} done=${step.completedSourcesCount ?? 0}/${step.totalSourcesCount ?? 13} remaining=${step.remainingSourcesCount ?? 0} ins=${step.insertedTotal ?? 0} upd=${step.updatedTotal ?? 0} skip=${step.skippedTotal ?? 0}`
      );

      const stepCount = Array.isArray(step.steps) ? step.steps.length : 0;
      if (step.allSourcesDone || Number(step.remainingSourcesCount ?? 0) === 0 || stepCount === 0) {
        break;
      }
    }

    try {
      const metaRes = await callApi({ action: 'backfill_catalog_meta', includeReport: false });
      console.log(
        `[http-worker] meta-backfill scanned=${metaRes.scanned ?? 0} barcodes=${metaRes.updatedBarcodes ?? 0} units=${metaRes.updatedUnits ?? 0}`
      );
    } catch (err) {
      console.warn(`[http-worker] meta-backfill skipped: ${err?.message || err}`);
    }
  }

  if (!opts.skipImages) {
    for (let b = 1; b <= opts.maxImageBatches; b++) {
      const img = await callApi({
        action: 'backfill_images',
        limit: 30,
        includeReport: false,
      });
      if (!img.r2Configured) {
        console.log('[http-worker] R2 not configured on target API.');
        break;
      }
      totals.imagesSynced += Number(img.synced || 0);
      totals.imagesRecovered += Number(img.recovered || 0);
      totals.imagesFailed += Number(img.failed || 0);
      console.log(
        `[http-worker] images batch=${b} synced=${img.synced ?? 0} recovered=${img.recovered ?? 0} failed=${img.failed ?? 0} remaining=${img.remainingPending ?? 0}`
      );
      if (!img.ok || Number(img.processed || 0) === 0 || Number(img.remainingPending || 0) === 0) {
        break;
      }
    }
  }

  if (!opts.skipEmbeddings) {
    let rateWaits = 0;
    for (let e = 1; e <= opts.maxEmbedBatches; e++) {
      const emb = await callApi({
        action: 'backfill_embeddings',
        pages: 80,
        includeReport: false,
      });
      totals.embedded += Number(emb.embedded || 0);
      if (emb.isDailyQuota) {
        console.log(`[http-worker] embeddings daily quota reached (${emb.error || 'quota'}), stopping cleanly.`);
        break;
      }
      if (emb.rateLimited) {
        if (rateWaits < 2 && Number(emb.retryAfterSec || 0) <= 65) {
          const waitSec = Math.max(5, Number(emb.retryAfterSec || 20));
          rateWaits++;
          console.log(`[http-worker] embeddings rate-limited, waiting ${waitSec}s before continuing...`);
          await new Promise((r) => setTimeout(r, waitSec * 1000));
          continue;
        }
        console.log(`[http-worker] embeddings rate-limited (${emb.error || '429'}), stopping cleanly.`);
        break;
      }
      console.log(
        `[http-worker] embeddings batch=${e} embedded=${emb.embedded ?? 0} remaining=${emb.remainingEstimate ?? 0}`
      );
      if (!emb.ok || Number(emb.processed || 0) === 0 || Number(emb.remainingEstimate || 0) === 0) {
        break;
      }
    }
  }

  console.log('[http-worker] Done:', JSON.stringify(totals, null, 2));
}

function resolveRunnerHost() {
  const explicit = (process.env.SPOT_RUNNER_HOST || '').trim();
  if (explicit) return explicit.slice(0, 40);
  return process.env.COOLIFY_FQDN || process.env.HOSTNAME ? 'hetzner-worker' : 'cli-direct';
}

/**
 * Without these the Supabase client silently degrades (no-op lease, nothing saved) and the run would
 * look "successful". Fail fast with a clear message instead.
 */
function assertDirectModeEnv() {
  const url = (process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || '').trim();
  const key = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  const problems = [];
  if (!url) problems.push('SUPABASE_URL is missing');
  else if (/\/rest\/v1\/?$/.test(url) || /\/$/.test(url)) {
    problems.push('SUPABASE_URL must be the bare origin (no trailing "/" or "/rest/v1")');
  }
  if (!key) problems.push('SUPABASE_SERVICE_ROLE_KEY is missing');
  if (problems.length > 0) {
    console.error(`[worker-config] ${problems.join('; ')}`);
    process.exit(2);
  }
}

async function main() {
  loadEnvFileIfPresent(path.join(REPO_ROOT, '.env.local'));
  loadEnvFileIfPresent(path.join(REPO_ROOT, '.env'));
  const opts = parseArgs(process.argv);

  if (opts.apiUrl && !opts.direct) {
    await runHttpApiBatchLoop(opts);
    return;
  }

  if (opts.embedCompare) {
    assertDirectModeEnv();
    ensureWorkerCompiled();
    registerBuildWorkerAliasHook();
    const require = Module.createRequire(import.meta.url);
    const { runEmbedCompare } = require(path.join(REPO_ROOT, 'build-worker', 'workers', 'embedCompareEntry.js'));
    const texts = opts.texts.filter(Boolean);
    console.log(await runEmbedCompare({
      texts: texts.length > 0 ? texts : ['קובה', 'קובות', 'קציצה', 'קציצות'],
      queries: opts.queries.filter(Boolean),
      traineeId: opts.trainee || undefined,
    }));
    return;
  }

  if (opts.repairWeightHistory) {
    assertDirectModeEnv();
    ensureWorkerCompiled();
    registerBuildWorkerAliasHook();
    const require = Module.createRequire(import.meta.url);
    const { runWeightHistoryRepair } = require(path.join(REPO_ROOT, 'build-worker', 'workers', 'weightHistoryRepairEntry.js'));
    const result = await runWeightHistoryRepair({ dryRun: opts.dryRun });
    console.log(`[weight-repair] ${opts.dryRun ? 'DRY RUN (nothing written)' : 'Complete'}:`, JSON.stringify(result, null, 2));
    if (result.stoppedBecause !== 'done' || result.failed > 0) process.exitCode = 1;
    return;
  }

  if (opts.personalEmbeddings) {
    assertDirectModeEnv();
    ensureWorkerCompiled();
    registerBuildWorkerAliasHook();
    const require = Module.createRequire(import.meta.url);
    const { runPersonalEmbeddingsBackfill } = require(path.join(REPO_ROOT, 'build-worker', 'workers', 'personalEmbeddingsEntry.js'));
    const result = await runPersonalEmbeddingsBackfill({
      maxNew: opts.maxNew,
      maxMinutes: opts.maxMinutesSet ? opts.maxMinutes : 30,
      dryRun: opts.dryRun,
    });
    console.log('[personal-embeddings] Complete:', JSON.stringify(result, null, 2));
    if (['db_error', 'too_many_failures', 'not_configured'].includes(result.stoppedBecause)) process.exitCode = 1;
    return;
  }

  if (opts.offDump) {
    assertDirectModeEnv();
    ensureWorkerCompiled();
    registerBuildWorkerAliasHook();
    const require = Module.createRequire(import.meta.url);
    const { runOffDumpImport } = require(path.join(REPO_ROOT, 'build-worker', 'workers', 'offDumpEntry.js'));
    const result = await runOffDumpImport({
      runnerHost: resolveRunnerHost(),
      maxMinutes: opts.maxMinutes,
      dryRun: opts.dryRun,
      limitIsraeliProducts: opts.limit || undefined,
    });
    console.log('[off-dump] Complete:', JSON.stringify(result, null, 2));
    if (result.failure) process.exitCode = 1;
    return;
  }

  if (opts.direct || fs.existsSync(path.join(REPO_ROOT, 'tsconfig.worker.json'))) {
    assertDirectModeEnv();
    const entryJs = ensureWorkerCompiled();
    registerBuildWorkerAliasHook();
    const require = Module.createRequire(import.meta.url);
    const { runWorkerCatalogCycle } = require(entryJs);

    const summary = await runWorkerCatalogCycle({
      sourceIds: opts.sources.length > 0 ? opts.sources : undefined,
      force: opts.force,
      skipCatalog: opts.skipCatalog,
      skipImages: opts.skipImages,
      skipEmbeddings: opts.skipEmbeddings,
      maxRoundsPerSource: opts.maxRounds,
      maxImageBatches: opts.maxImageBatches,
      maxEmbedBatches: opts.maxEmbedBatches,
      runnerHost: resolveRunnerHost(),
    });
    console.log('[direct-worker] Complete:', JSON.stringify(summary, null, 2));
    return;
  }

  await runHttpApiBatchLoop(opts);
}

for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    console.error(`[worker] received ${sig}, exiting (checkpoints are resumable)`);
    process.exit(143);
  });
}

main()
  .then(() => {
    // Explicit exit: don't let keep-alive sockets / timers hold the scheduled-task container open.
    process.exit(process.exitCode ?? 0);
  })
  .catch((err) => {
    console.error('[worker-fatal]', err);
    process.exit(1);
  });
