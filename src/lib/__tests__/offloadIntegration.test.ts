/**
 * Base64 -> R2 offload (src/lib/mediaOffload.ts) end to end against a REAL Postgres through PostgREST, with the
 * production data shape: the same inline image stored as `meals.<slot>.photoDataUrl` AND `photoDataUrls[0]`,
 * and a webp as `photoDataUrls[1]`. Cloudflare R2 is faked. Same gating as workerIntegration.test.ts.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

const URL_ = process.env.SPOT_TEST_SUPABASE_URL || '';
const SERVICE = process.env.SPOT_TEST_SERVICE_KEY || '';
const ANON = process.env.SPOT_TEST_ANON_KEY || '';
const enabled = Boolean(URL_ && SERVICE && ANON);
const opts = { skip: enabled ? false : 'SPOT_TEST_SUPABASE_URL / _SERVICE_KEY / _ANON_KEY not set' };

const realFetch = globalThis.fetch;
const RUN = crypto.randomBytes(3).toString('hex');
const T_PNG = `trainee-offload-${RUN}-png`;
const T_WEBP = `trainee-offload-${RUN}-webp`;

let offload: typeof import('../mediaOffload');
let r2Puts: Array<{ key: string; contentType: string; bytes: number }> = [];
let r2Mode: 'ok' | 'put-403' = 'ok';

const rest = (path: string, init: RequestInit = {}) =>
  realFetch(`${URL_}/rest/v1/${path}`, {
    ...init,
    headers: {
      apikey: SERVICE,
      Authorization: `Bearer ${SERVICE}`,
      'content-type': 'application/json',
      Prefer: 'return=representation',
    },
  });
const logsOf = async (id: string) => JSON.stringify((await (await rest(`trainees?id=eq.${id}&select=logs`)).json())[0]?.logs ?? {});

/** PNG-looking blob of N raw bytes -> data URL (like the 737 kB base64 image in production: ~552 KB raw). */
const dataUrl = (mime: string, magic: number[], rawBytes: number) =>
  `data:${mime};base64,` + Buffer.concat([Buffer.from(magic), crypto.randomBytes(rawBytes - magic.length)]).toString('base64');
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const WEBP_MAGIC = [0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50];

function seedRow(id: string, meals: Record<string, unknown>) {
  return rest('trainees', {
    method: 'POST',
    body: JSON.stringify({
      id,
      name: id,
      workout_template: {},
      rest_template: {},
      logs: { '2026-11-26': { date: '2026-11-26', meals } },
    }),
  });
}

before(async () => {
  if (!enabled) return;
  const host = new globalThis.URL(URL_).hostname;
  assert.ok(['127.0.0.1', 'localhost', '::1'].includes(host), `refusing non-loopback SUPABASE URL ${host}`);
  const env = process.env as Record<string, string | undefined>;
  env.SUPABASE_URL = URL_;
  env.SUPABASE_SERVICE_ROLE_KEY = SERVICE;
  delete env.SUPABASE_ANON_KEY;
  delete env.NEXT_PUBLIC_SUPABASE_URL;
  delete env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  env.NODE_ENV = 'test';
  env.CLOUDFLARE_ACCOUNT_ID = 'acct123';
  env.R2_ACCESS_KEY_ID = 'AKIATEST';
  env.R2_SECRET_ACCESS_KEY = 'secret';
  env.R2_PRIVATE_BUCKET = 'fitness-private-media';
  env.MEDIA_PRIVATE_DRIVER = 'r2';

  // import everything BEFORE faking fetch: supabase-js and aws4fetch capture the fetch they see at creation
  offload = await import('../mediaOffload');
  await import('../supabase');
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    // aws4fetch (used for R2) calls fetch(new Request(...)), supabase-js calls fetch(url, init)
    const isReq = typeof Request !== 'undefined' && input instanceof Request;
    const url = isReq ? (input as Request).url : String(input);
    if (url.startsWith(URL_)) return realFetch(input, init);
    if (url.includes('.r2.cloudflarestorage.com')) {
      const method = isReq ? (input as Request).method : init?.method;
      const m = url.match(/\.com\/([^/]+)\/(.+)$/);
      if (method === 'PUT') {
        if (r2Mode === 'put-403') return new Response('<Error><Code>AccessDenied</Code></Error>', { status: 403 });
        const bytes = isReq ? (await (input as Request).clone().arrayBuffer()).byteLength : (init!.body as Uint8Array).byteLength;
        const contentType = isReq ? (input as Request).headers.get('content-type') || '' : '';
        r2Puts.push({ key: decodeURIComponent(m![2]), contentType, bytes });
        return new Response(null, { status: 200 });
      }
      return new Response('', { status: 404 });
    }
    return new Response('', { status: 404 });
  }) as typeof fetch;
});

after(async () => {
  globalThis.fetch = realFetch;
  if (enabled) {
    await rest(`trainees?id=in.(${T_PNG},${T_WEBP})`, { method: 'DELETE' });
  }
});

describe('base64 -> R2 offload, production data shape', opts, () => {
  it('moves a 737 kB inline PNG stored twice (photoDataUrl + photoDataUrls[0]) to R2 and rewrites BOTH references', async () => {
    const png = dataUrl('image/png', PNG_MAGIC, 552_000);
    assert.ok(png.length > 700_000 && png.length < 760_000, `size like production: ${png.length}`);
    assert.ok((await seedRow(T_PNG, { 'meal-4': { photoDataUrl: png, photoDataUrls: [png] } })).ok);
    assert.match(await logsOf(T_PNG), /data:image\/png;base64/);

    r2Puts = [];
    const res = await offload.offloadTraineeInlineBase64ToR2(T_PNG, 15);
    assert.deepEqual(res, { offloadedCount: 1, remainingCount: 0 }, JSON.stringify(res));
    assert.equal(r2Puts.length, 1, 'the duplicate data URL is uploaded once');
    assert.equal(r2Puts[0].contentType, 'image/png');
    assert.equal(r2Puts[0].bytes, 552_000);
    assert.match(r2Puts[0].key, new RegExp(`^trainees/${T_PNG}/meal/[0-9a-f]{16}\\.png$`));

    const after_ = await logsOf(T_PNG);
    assert.ok(!after_.includes('data:image'), 'no inline image left in the row');
    assert.equal((after_.match(/\/api\/media\/view\?path=/g) || []).length, 2, 'both references point to the media URL');
    assert.ok(after_.length < 2_000, `row shrank to ${after_.length} bytes`);
  });

  it('moves a webp stored as photoDataUrls[1] next to a normal URL (the second trainee)', async () => {
    const webp = dataUrl('image/webp', WEBP_MAGIC, 107_000);
    assert.ok((await seedRow(T_WEBP, { 'meal-2': { photoDataUrls: ['https://example.com/a.jpg', webp] } })).ok);
    r2Puts = [];
    const res = await offload.offloadTraineeInlineBase64ToR2(T_WEBP, 15);
    assert.deepEqual(res, { offloadedCount: 1, remainingCount: 0 }, JSON.stringify(res));
    assert.equal(r2Puts[0].contentType, 'image/webp');
    const after_ = await logsOf(T_WEBP);
    assert.ok(!after_.includes('data:image'));
    assert.ok(after_.includes('https://example.com/a.jpg'), 'the existing normal URL is untouched');
  });

  it('when R2 refuses the upload (e.g. a read-only token) the images stay inline and the failure is visible', async () => {
    const id = `${T_PNG}-denied`;
    const png = dataUrl('image/png', PNG_MAGIC, 20_000);
    assert.ok((await seedRow(id, { 'meal-1': { photoDataUrl: png } })).ok);
    r2Mode = 'put-403';
    try {
      const res = await offload.offloadTraineeInlineBase64ToR2(id, 15);
      assert.equal(res.offloadedCount, 0);
      assert.equal(res.remainingCount, 1, 'reported as still inline, so the caller can tell the offload did not work');
      assert.match(await logsOf(id), /data:image\/png/);
    } finally {
      r2Mode = 'ok';
      await rest(`trainees?id=eq.${id}`, { method: 'DELETE' });
    }
  });
});
