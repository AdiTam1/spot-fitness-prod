#!/usr/bin/env node
/**
 * SPOT FITNESS — Idempotent Zero-Downtime Private Media Migration (MinIO -> Cloudflare R2)
 *
 * Copies existing `meal-media` objects from Supabase Storage (MinIO on Hetzner) into the
 * private Cloudflare R2 bucket (`fitness-private-media`) preserving exact object keys so
 * all `/api/media/view?path=...` links stored in PostgreSQL work unchanged.
 *
 * Safe to run any number of times: it only COPIES (never deletes the source, never touches the database) and skips
 * objects that already exist in R2. Always start with --dry-run.
 *
 * Env (the Coolify worker app already has all of them): SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY,
 *   CLOUDFLARE_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, optional R2_PRIVATE_BUCKET
 *   (default fitness-private-media). R2_ENDPOINT overrides the R2 URL (tests only).
 *
 * Usage:
 *   node scripts/migrate-private-media-to-r2.mjs [--dry-run] [--limit=500] [--concurrency=4] [--manifest=/tmp/keys.txt]
 *
 * Tip on spot-db-prod (fast zero-pagination key export):
 *   docker exec -i <supabase-db-container> psql -U postgres -d postgres -t -A \
 *     -c "SELECT name FROM storage.objects WHERE bucket_id = 'meal-media' ORDER BY name" > /tmp/meal_media_keys.txt
 *   node scripts/migrate-private-media-to-r2.mjs --manifest=/tmp/meal_media_keys.txt
 */

import fs from 'node:fs';
import { createClient } from '@supabase/supabase-js';
import { AwsClient } from 'aws4fetch';

const SAFE_MEDIA_PATH_RE =
  /^(trainees|coaches)\/[a-zA-Z0-9_-]{3,80}\/[a-z_]{3,24}\/[a-zA-Z0-9_-]{4,80}(?:\/[a-zA-Z0-9._-]{4,80})?\.(jpg|jpeg|webp|png|heic|heif)$/i;
const MAX_MEAL_MEDIA_BYTES = 3_500_000;
const SOURCE_BUCKET = 'meal-media';

function parseArgs(argv) {
  const opts = { dryRun: false, limit: Infinity, concurrency: 4, manifest: '' };
  for (const arg of argv.slice(2)) {
    if (arg === '--dry-run') opts.dryRun = true;
    else if (arg.startsWith('--limit=')) opts.limit = Math.max(1, Number(arg.slice(8)) || Infinity);
    else if (arg.startsWith('--concurrency=')) opts.concurrency = Math.min(8, Math.max(1, Number(arg.slice(14)) || 4));
    else if (arg.startsWith('--manifest=')) opts.manifest = arg.slice(11).trim();
  }
  return opts;
}

function detectSafeImageMime(buf) {
  if (!buf || buf.length < 12) return null;
  const head = buf.subarray(0, Math.min(buf.length, 64)).toString('utf8').trimStart().toLowerCase();
  if (head.startsWith('<svg') || head.startsWith('<?xml') || head.startsWith('<!doctype') || head.startsWith('<html')) {
    return null;
  }
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 && buf.subarray(8, 12).toString('ascii') === 'WEBP') {
    return 'image/webp';
  }
  if (buf[4] === 0x66 && buf[5] === 0x74 && buf[6] === 0x79 && buf[7] === 0x70) {
    const brand = buf.subarray(8, 12).toString('ascii').toLowerCase();
    if (brand === 'mif1' || brand === 'msf1') return 'image/heif';
    if (['heic', 'heix', 'hevc', 'hevx'].includes(brand)) return 'image/heic';
  }
  return null;
}

/**
 * Fail fast with an actionable message instead of thousands of per-object errors:
 * GET of a key that cannot exist -> 404 NoSuchKey means "credentials and bucket are fine".
 */
async function preflightR2(r2, r2Base, bucket) {
  const res = await r2.fetch(`${r2Base}/${encodeURIComponent(bucket)}/__spot_preflight__/probe.txt`, { method: 'GET' });
  const text = await res.text().catch(() => '');
  if (res.ok || (res.status === 404 && /NoSuchKey/i.test(text))) return;
  if (res.status === 404) {
    throw new Error(
      `R2 bucket "${bucket}" does not exist. Create it in Cloudflare (R2 -> Create bucket) or set R2_PRIVATE_BUCKET to the right name.`
    );
  }
  if (res.status === 401 || res.status === 403) {
    throw new Error(
      `R2 rejected the credentials (HTTP ${res.status}). Check CLOUDFLARE_ACCOUNT_ID / R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY and that the API token has "Object Read & Write" on bucket "${bucket}".`
    );
  }
  throw new Error(`R2 preflight failed: HTTP ${res.status} ${text.slice(0, 120)}`);
}

function encodeR2Key(key) {
  return key.split('/').filter(Boolean).map(encodeURIComponent).join('/');
}

async function listAllObjectsBfs(supabase, maxItems, sizeByPath) {
  const queue = [''];
  const filePaths = [];
  const limit = 100;

  while (queue.length > 0 && filePaths.length < maxItems) {
    const prefix = queue.shift();
    let offset = 0;

    while (filePaths.length < maxItems) {
      const { data, error } = await supabase.storage.from(SOURCE_BUCKET).list(prefix, {
        limit,
        offset,
        sortBy: { column: 'name', order: 'asc' },
      });
      if (error) {
        throw new Error(`Storage list error at "${prefix}": ${error.message}`);
      }
      if (!data || data.length === 0) break;

      for (const item of data) {
        const joined = prefix ? `${prefix}/${item.name}` : item.name;
        if (item.id === null) {
          queue.push(joined);
        } else {
          filePaths.push(joined);
          const size = Number(item.metadata && item.metadata.size);
          if (Number.isFinite(size) && size >= 0) sizeByPath.set(joined, size);
          if (filePaths.length >= maxItems) break;
        }
      }

      if (data.length < limit) break;
      offset += limit;
    }
  }
  return filePaths;
}

async function main() {
  const opts = parseArgs(process.argv);

  const supabaseUrl = (process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || '').trim();
  const serviceKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  const accountId = (process.env.CLOUDFLARE_ACCOUNT_ID || '').trim();
  const accessKeyId = (process.env.R2_ACCESS_KEY_ID || '').trim();
  const secretAccessKey = (process.env.R2_SECRET_ACCESS_KEY || '').trim();
  const privateBucket = (process.env.R2_PRIVATE_BUCKET || 'fitness-private-media').trim();

  if (!supabaseUrl || !serviceKey || !accountId || !accessKeyId || !secretAccessKey) {
    console.error(
      'Missing required env vars: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, CLOUDFLARE_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY'
    );
    process.exit(1);
  }

  const r2Base = (process.env.R2_ENDPOINT || `https://${accountId}.r2.cloudflarestorage.com`).replace(/\/+$/, '');
  const supabase = createClient(supabaseUrl, serviceKey, { auth: { persistSession: false } });
  const r2 = new AwsClient({ accessKeyId, secretAccessKey, service: 's3', region: 'auto' });

  console.log(
    `[plan] ${opts.dryRun ? 'DRY RUN (nothing is written)' : 'REAL RUN (copy only; nothing is deleted)'}: ` +
      `Supabase Storage "${SOURCE_BUCKET}" -> R2 bucket "${privateBucket}", concurrency=${opts.concurrency}`
  );
  await preflightR2(r2, r2Base, privateBucket);
  console.log('[preflight] R2 credentials and bucket OK');

  // sizes reported by the storage listing (not available with --manifest): lets us skip unusable files without downloading
  const sizeByPath = new Map();
  let objectPaths = [];
  if (opts.manifest) {
    const raw = fs.readFileSync(opts.manifest, 'utf8');
    objectPaths = raw
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, Number.isFinite(opts.limit) ? opts.limit : undefined);
    console.log(`[manifest] Loaded ${objectPaths.length} object keys from ${opts.manifest}`);
  } else {
    console.log('[bfs] Traversing Supabase Storage meal-media recursively (limit=100 pagination)...');
    objectPaths = await listAllObjectsBfs(supabase, opts.limit, sizeByPath);
    console.log(`[bfs] Discovered ${objectPaths.length} file objects`);
  }

  const stats = {
    total: objectPaths.length,
    copied: 0,
    skippedExisting: 0,
    skippedInvalidOrOversized: 0,
    errors: 0,
    bytesCopied: 0,
    dryRun: opts.dryRun,
    // paths that will keep being served through the Vercel function (not copied): a few examples to inspect
    invalidSamples: [],
  };
  const noteInvalid = (p, why) => {
    stats.skippedInvalidOrOversized++;
    if (stats.invalidSamples.length < 5) stats.invalidSamples.push(`${why}: ${p}`);
  };
  let processed = 0;

  let cursor = 0;
  async function worker() {
    while (true) {
      const idx = cursor++;
      if (idx >= objectPaths.length) return;
      const objectPath = objectPaths[idx];

      processed++;
      if (processed % 100 === 0) {
        console.log(
          `[progress] processed=${processed}/${objectPaths.length} ${opts.dryRun ? 'would-copy' : 'copied'}=${stats.copied} existing=${stats.skippedExisting} invalid=${stats.skippedInvalidOrOversized} errors=${stats.errors}`
        );
      }
      if (!SAFE_MEDIA_PATH_RE.test(objectPath) || objectPath.includes('..')) {
        noteInvalid(objectPath, 'path pattern');
        continue;
      }

      const knownSize = sizeByPath.get(objectPath);
      if (knownSize !== undefined && (knownSize > MAX_MEAL_MEDIA_BYTES || knownSize < 12)) {
        noteInvalid(objectPath, `size ${knownSize} B`);
        continue;
      }

      const r2Url = `${r2Base}/${encodeURIComponent(privateBucket)}/${encodeR2Key(objectPath)}`;

      try {
        // Idempotent guard: skip if already present in R2 with non-zero size
        const headRes = await r2.fetch(r2Url, { method: 'HEAD' });
        if (headRes.ok) {
          const r2Len = Number(headRes.headers.get('content-length') || 0);
          if (r2Len > 12 && r2Len <= MAX_MEAL_MEDIA_BYTES) {
            stats.skippedExisting++;
            continue;
          }
        } else if (headRes.status !== 404) {
          throw new Error(`HEAD ${objectPath} returned HTTP ${headRes.status}`);
        }

        if (opts.dryRun) {
          stats.copied++;
          continue;
        }

        const { data: blobData, error: dlErr } = await supabase.storage.from(SOURCE_BUCKET).download(objectPath);
        if (dlErr || !blobData) {
          throw new Error(`MinIO download failed: ${dlErr?.message || 'empty blob'}`);
        }
        const buf = Buffer.from(await blobData.arrayBuffer());
        if (buf.byteLength > MAX_MEAL_MEDIA_BYTES || buf.byteLength < 12) {
          noteInvalid(objectPath, `size ${buf.byteLength} B`);
          continue;
        }
        const mime = detectSafeImageMime(buf);
        if (!mime) {
          noteInvalid(objectPath, 'not a safe image');
          continue;
        }

        const putRes = await r2.fetch(r2Url, {
          method: 'PUT',
          headers: {
            'Content-Type': mime,
            'Cache-Control': 'private, max-age=31536000, immutable',
          },
          body: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
        });
        if (!putRes.ok) {
          const msg = await putRes.text().catch(() => '');
          throw new Error(`R2 PUT ${putRes.status}: ${msg.slice(0, 120)}`);
        }

        stats.copied++;
        stats.bytesCopied += buf.byteLength;
      } catch (err) {
        stats.errors++;
        console.error(`[error] ${objectPath}:`, err instanceof Error ? err.message : String(err));
      }
    }
  }

  await Promise.all(Array.from({ length: opts.concurrency }, () => worker()));
  console.log('[done] Migration summary:', JSON.stringify(stats, null, 2));
  if (opts.dryRun) {
    console.log(`[next] ${stats.copied} object(s) would be copied. If that looks right, run again WITHOUT --dry-run.`);
    console.log('[note] A dry run does not download files, so it cannot detect corrupt or non-image files: the real run may copy slightly fewer.');
  } else if (stats.errors > 0) {
    console.log('[next] Some objects failed. The script is idempotent: just run it again.');
  } else {
    console.log('[next] Done. Open a meal photo in the app and check DevTools -> Network: /api/media/view should answer 307.');
  }
  if (stats.skippedInvalidOrOversized > 0) {
    console.log(
      `[note] ${stats.skippedInvalidOrOversized} object(s) were not copied (unexpected path, not an image, or > 3.5 MB); they keep being served through the app. Examples above in "invalidSamples".`
    );
  }
  if (stats.errors > 0) process.exit(2);
}

main().catch((err) => {
  console.error('[fatal]', err);
  process.exit(1);
});
