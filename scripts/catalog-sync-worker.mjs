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
 *   --max-rounds=35              Max checkpoint pages per source in one run
 *   --max-image-batches=80       Max batches of 40 images per run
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
    maxRounds: 35,
    maxImageBatches: 80,
  };
  for (const arg of argv.slice(2)) {
    if (arg === '--direct') opts.direct = true;
    else if (arg === '--force') opts.force = true;
    else if (arg === '--skip-catalog') opts.skipCatalog = true;
    else if (arg === '--skip-images') opts.skipImages = true;
    else if (arg === '--skip-embeddings') opts.skipEmbeddings = true;
    else if (arg.startsWith('--api-url=')) opts.apiUrl = arg.slice(10).trim().replace(/\/+$/, '');
    else if (arg.startsWith('--source=')) {
      opts.sources = arg.slice(9).split(',').map((s) => s.trim()).filter(Boolean);
    } else if (arg.startsWith('--max-rounds=')) {
      opts.maxRounds = Math.max(1, Number(arg.slice(13)) || 35);
    } else if (arg.startsWith('--max-image-batches=')) {
      opts.maxImageBatches = Math.max(1, Number(arg.slice(20)) || 80);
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
  if (fs.existsSync(entryJs)) return entryJs;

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

  const totals = { inserted: 0, updated: 0, skipped: 0, imagesSynced: 0, imagesRecovered: 0 };

  if (!opts.skipCatalog) {
    for (let round = 1; round <= opts.maxRounds; round++) {
      const step = await callApi({
        action: 'sync_catalog_step',
        sourceIds: opts.sources.length > 0 ? opts.sources : undefined,
        maxRequestsPerSource: 4,
        maxItemsPerSource: 100,
        force: opts.force,
        runnerHost: process.env.GITHUB_ACTIONS ? 'github-actions' : 'cli-http-worker',
      });
      totals.inserted += Number(step.insertedTotal || 0);
      totals.updated += Number(step.updatedTotal || 0);
      totals.skipped += Number(step.skippedTotal || 0);
      console.log(
        `[http-worker] catalog round=${round} ins=${step.insertedTotal} upd=${step.updatedTotal} skip=${step.skippedTotal}`
      );
      const anyActive = Array.isArray(step.steps) && step.steps.some((s) => !s.done && !s.blocked && !s.error);
      if (!anyActive) break;
    }
  }

  if (!opts.skipImages) {
    for (let b = 1; b <= opts.maxImageBatches; b++) {
      const img = await callApi({
        action: 'backfill_images',
        limit: 30,
      });
      if (!img.r2Configured) {
        console.log('[http-worker] R2 not configured on target API.');
        break;
      }
      totals.imagesSynced += Number(img.synced || 0);
      totals.imagesRecovered += Number(img.recovered || 0);
      console.log(
        `[http-worker] images batch=${b} synced=${img.synced} recovered=${img.recovered} remaining=${img.remainingPending}`
      );
      if (!img.ok || Number(img.processed || 0) === 0 || Number(img.remainingPending || 0) === 0) {
        break;
      }
    }
  }

  console.log('[http-worker] Done:', JSON.stringify(totals, null, 2));
}

async function main() {
  loadEnvFileIfPresent(path.join(REPO_ROOT, '.env.local'));
  loadEnvFileIfPresent(path.join(REPO_ROOT, '.env'));
  const opts = parseArgs(process.argv);

  if (opts.apiUrl && !opts.direct) {
    await runHttpApiBatchLoop(opts);
    return;
  }

  if (opts.direct || fs.existsSync(path.join(REPO_ROOT, 'tsconfig.worker.json'))) {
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
      runnerHost: process.env.COOLIFY_FQDN || process.env.HOSTNAME ? 'hetzner-worker' : 'cli-direct',
    });
    console.log('[direct-worker] Complete:', JSON.stringify(summary, null, 2));
    return;
  }

  await runHttpApiBatchLoop(opts);
}

main().catch((err) => {
  console.error('[worker-fatal]', err);
  process.exit(1);
});
