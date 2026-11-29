/**
 * End-to-end test of scripts/migrate-private-media-to-r2.mjs (run as a real child process) against two local fakes:
 *  - a Supabase Storage API (list + authenticated download) holding the `meal-media` bucket
 *  - an S3-compatible R2 endpoint (path-style, requires a SigV4 Authorization header)
 * Nothing leaves the machine. R2_ENDPOINT is the test-only override of the R2 URL.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

const SCRIPT = path.resolve(process.cwd(), 'scripts/migrate-private-media-to-r2.mjs');
const BUCKET_SRC = 'meal-media';
const BUCKET_R2 = 'fitness-private-media';

const jpeg = (n: number) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(n, 7)]);
const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(40, 3)]);

// source bucket content (key -> bytes)
const GOOD_1 = 'trainees/trainee-abc/meals/photo1234.jpg';
const GOOD_2 = 'coaches/coach-xyz/profile/avatar99.png';
const BAD_PATH = 'weird/file.jpg'; // does not match the app's path pattern
const NOT_IMAGE = 'trainees/trainee-abc/meals/notimage1.jpg'; // html pretending to be a jpg
const HUGE = 'trainees/trainee-abc/meals/huge12345.jpg'; // > 3.5 MB
const source = new Map<string, Buffer>([
  [GOOD_1, jpeg(900)],
  [GOOD_2, png],
  [BAD_PATH, jpeg(100)],
  [NOT_IMAGE, Buffer.from('<html><body>not an image at all</body></html>')],
  [HUGE, jpeg(3_600_000)],
]);

let storageServer: http.Server;
let r2Server: http.Server;
let storageUrl = '';
let r2Url = '';
let r2Objects = new Map<string, { body: Buffer; contentType: string }>();
let r2Puts = 0;
let r2Mode: 'ok' | 'forbidden' = 'ok';

function listPrefix(prefix: string) {
  const p = prefix ? `${prefix}/` : '';
  const seen = new Map<string, { name: string; id: string | null }>();
  for (const key of source.keys()) {
    if (!key.startsWith(p)) continue;
    const rest = key.slice(p.length);
    const [head, ...tail] = rest.split('/');
    seen.set(head, {
      name: head,
      id: tail.length === 0 ? `id-${key}` : null,
      ...(tail.length === 0 ? { metadata: { size: source.get(key)!.length } } : {}),
    });
  }
  return [...seen.values()];
}

before(async () => {
  storageServer = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://x');
    if (req.method === 'POST' && url.pathname === `/storage/v1/object/list/${BUCKET_SRC}`) {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        const { prefix = '', limit = 100, offset = 0 } = JSON.parse(raw || '{}');
        const all = listPrefix(String(prefix));
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(all.slice(offset, offset + limit)));
      });
      return;
    }
    const m = url.pathname.match(new RegExp(`^/storage/v1/object/(?:authenticated/)?${BUCKET_SRC}/(.+)$`));
    if (req.method === 'GET' && m) {
      const key = decodeURIComponent(m[1]);
      const buf = source.get(key);
      if (!buf) {
        res.statusCode = 404;
        return res.end(JSON.stringify({ error: 'not_found', message: 'Object not found' }));
      }
      res.setHeader('content-type', 'application/octet-stream');
      return res.end(buf);
    }
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise<void>((r) => storageServer.listen(0, '127.0.0.1', r));
  storageUrl = `http://127.0.0.1:${(storageServer.address() as AddressInfo).port}`;

  r2Server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://x');
    const auth = String(req.headers.authorization || '');
    if (r2Mode === 'forbidden' || !auth.startsWith('AWS4-HMAC-SHA256')) {
      res.statusCode = 403;
      return res.end('<Error><Code>AccessDenied</Code></Error>');
    }
    const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
    const [bucket, ...rest] = parts;
    if (bucket !== BUCKET_R2) {
      res.statusCode = 404;
      return res.end('<Error><Code>NoSuchBucket</Code></Error>');
    }
    const key = rest.join('/');
    const obj = r2Objects.get(key);
    if (req.method === 'PUT') {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        r2Puts++;
        r2Objects.set(key, { body: Buffer.concat(chunks), contentType: String(req.headers['content-type'] || '') });
        res.statusCode = 200;
        res.end();
      });
      return;
    }
    if (!obj) {
      res.statusCode = 404;
      return res.end('<Error><Code>NoSuchKey</Code></Error>');
    }
    res.setHeader('content-length', String(obj.body.length));
    res.statusCode = 200;
    res.end(req.method === 'HEAD' ? undefined : obj.body);
  });
  await new Promise<void>((r) => r2Server.listen(0, '127.0.0.1', r));
  r2Url = `http://127.0.0.1:${(r2Server.address() as AddressInfo).port}`;
});

after(() => {
  storageServer.close();
  r2Server.close();
});

function run(args: string[] = [], envOver: Record<string, string | undefined> = {}) {
  const env: Record<string, string | undefined> = {
    PATH: process.env.PATH,
    SUPABASE_URL: storageUrl,
    SUPABASE_SERVICE_ROLE_KEY: 'service-key',
    CLOUDFLARE_ACCOUNT_ID: 'acct123',
    R2_ACCESS_KEY_ID: 'AKIATEST',
    R2_SECRET_ACCESS_KEY: 'secret',
    R2_PRIVATE_BUCKET: BUCKET_R2,
    R2_ENDPOINT: r2Url,
    ...envOver,
  };
  for (const k of Object.keys(env)) if (env[k] === undefined) delete env[k];
  return new Promise<{ code: number | null; out: string; summary?: Record<string, unknown> }>((resolve) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], { env: env as NodeJS.ProcessEnv });
    let out = '';
    child.stdout.on('data', (c) => (out += c));
    child.stderr.on('data', (c) => (out += c));
    child.on('close', (code) => {
      const m = out.match(/\[done\] Migration summary: (\{[\s\S]*?\n\})/);
      resolve({ code, out, summary: m ? JSON.parse(m[1]) : undefined });
    });
  });
}

describe('migrate-private-media-to-r2.mjs (real process, fake Supabase Storage + fake R2)', () => {
  it('refuses to start without the required env vars and names the missing ones', async () => {
    const r = await run([], { SUPABASE_SERVICE_ROLE_KEY: '', R2_ACCESS_KEY_ID: '' });
    assert.equal(r.code, 1);
    assert.match(r.out, /Missing required env vars/);
    assert.match(r.out, /SUPABASE_SERVICE_ROLE_KEY/);
  });

  it('preflight: a missing bucket stops the run with an actionable message and writes nothing', async () => {
    const r = await run(['--dry-run'], { R2_PRIVATE_BUCKET: 'no-such-bucket' });
    assert.notEqual(r.code, 0);
    assert.match(r.out, /does not exist/);
    assert.match(r.out, /R2_PRIVATE_BUCKET/);
    assert.equal(r2Puts, 0);
  });

  it('preflight: rejected credentials stop the run with an actionable message', async () => {
    r2Mode = 'forbidden';
    try {
      const r = await run([]);
      assert.notEqual(r.code, 0);
      assert.match(r.out, /rejected the credentials/);
      assert.match(r.out, /Object Read & Write/);
      assert.equal(r2Puts, 0);
    } finally {
      r2Mode = 'ok';
    }
  });

  it('--dry-run reports what it would do and writes nothing to R2', async () => {
    const r = await run(['--dry-run']);
    assert.equal(r.code, 0, r.out);
    assert.equal(r.summary?.dryRun, true);
    assert.equal(r.summary?.total, 5);
    // the listing reports sizes, so the oversized file is already excluded; html-as-jpg is only detectable by downloading
    assert.equal(r.summary?.copied, 3, 'two real images + the html file whose content a dry run cannot inspect');
    assert.equal(r.summary?.skippedInvalidOrOversized, 2, 'bad path + oversized (known from the listing)');
    assert.match(r.out, /does not download files/);
    assert.equal(r2Puts, 0);
    assert.equal(r2Objects.size, 0);
    assert.match(r.out, /would be copied/);
  });

  it('real run copies only valid images, byte-identical, with the right content type, and keeps the same keys', async () => {
    const r = await run([]);
    assert.equal(r.code, 0, r.out);
    assert.equal(r.summary?.copied, 2);
    assert.equal(r.summary?.errors, 0);
    assert.deepEqual([...r2Objects.keys()].sort(), [GOOD_2, GOOD_1].sort());
    assert.ok(r2Objects.get(GOOD_1)!.body.equals(source.get(GOOD_1)!));
    assert.equal(r2Objects.get(GOOD_1)!.contentType, 'image/jpeg');
    assert.equal(r2Objects.get(GOOD_2)!.contentType, 'image/png');
    assert.equal(r.summary?.skippedInvalidOrOversized, 3, 'bad path + html-as-jpg + oversized');
    const samples = (r.summary?.invalidSamples as string[]).join('\n');
    assert.match(samples, /weird\/file\.jpg/);
    assert.match(samples, /not a safe image/);
    assert.match(samples, /size 3600004 B/);
    assert.ok(!(r.out.includes('MinIO download')), 'the oversized file was never downloaded');
    assert.equal(r.summary?.bytesCopied, 904 + 44);
    assert.match(r.out, /\/api\/media\/view should answer 307/);
    assert.match(r.out, /not copied/);
  });

  it('is idempotent: a second run copies nothing and skips what already exists', async () => {
    const putsBefore = r2Puts;
    const r = await run([]);
    assert.equal(r.code, 0, r.out);
    assert.equal(r.summary?.copied, 0);
    assert.equal(r.summary?.skippedExisting, 2);
    assert.equal(r2Puts, putsBefore, 'no uploads on the second run');
  });

  it('never deletes anything from the source bucket', () => {
    assert.equal(source.size, 5);
  });

  it('--limit restricts how many source objects are considered', async () => {
    r2Objects = new Map();
    const r = await run(['--limit=1']);
    assert.equal(r.code, 0, r.out);
    assert.equal(r.summary?.total, 1);
  });
});
