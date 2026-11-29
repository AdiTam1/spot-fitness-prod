/**
 * Payload-size behaviour of /api/admin/scrapers (Vercel Fast Origin Transfer), against the local-file store.
 * - GET returns the report + flags only; diagnostics/preview are opt-in (?include=...)
 * - batch POSTs: includeReport false / 'when_done' / default
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import {
  isLastCatalogBatch,
  isLastImageBatch,
  parseIncludeParam,
  wantsReport,
} from '../scrapers/reportPayload';

const env = process.env as Record<string, string | undefined>;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spot-scrapers-payload-'));
const originalCwd = process.cwd();
process.chdir(tmp);
for (const k of [
  'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_ANON_KEY', 'NEXT_PUBLIC_SUPABASE_URL',
  'NEXT_PUBLIC_SUPABASE_ANON_KEY', 'CRON_SECRET', 'CLOUDFLARE_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY',
]) delete env[k];
env.NODE_ENV = 'test';
env.AUTH_SECRET = 'payload-test-secret';
env.COACH_EMAIL = 'admin@payload.test';
env.COACH_PASSWORD = 'Admin-Pass-1';
env.COACH_INVITE_CODE = 'payload-invite';

type Handler = (req: NextRequest) => Promise<Response> | Response;
let route: Record<string, Handler>;
let adminCookie = '';
let n = 0;

const mk = (url: string, method: string, body?: unknown) =>
  new NextRequest(`http://localhost${url}`, {
    method,
    headers: {
      'x-real-ip': `198.51.100.${(n++ % 250) + 1}`,
      cookie: adminCookie,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

before(async () => {
  const sess = (await import('../../app/api/auth/session/route')) as unknown as Record<string, Handler>;
  const res = await sess.POST(
    new NextRequest('http://localhost/api/auth/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-real-ip': '198.51.100.250' },
      body: JSON.stringify({ action: 'login', email: 'admin@payload.test', password: 'Admin-Pass-1' }),
    })
  );
  adminCookie = res.headers.getSetCookie().find((c) => c.startsWith('spot_session_token='))!.split(';')[0];
  assert.ok(adminCookie);
  route = (await import('../../app/api/admin/scrapers/route')) as unknown as Record<string, Handler>;
});
after(() => {
  process.chdir(originalCwd);
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('wantsReport / loop-end predicates (pure)', () => {
  it('default always includes the report; false never; when_done only on the last batch', () => {
    assert.equal(wantsReport(undefined, false), true);
    assert.equal(wantsReport(true, false), true);
    assert.equal(wantsReport(false, true), false);
    assert.equal(wantsReport('when_done', false), false);
    assert.equal(wantsReport('when_done', true), true);
  });

  it('catalog loop end matches the admin panel (done / nothing remaining / nothing ran)', () => {
    assert.equal(isLastCatalogBatch({ allSourcesDone: false, remainingSourcesCount: 3, steps: [{}] }), false);
    assert.equal(isLastCatalogBatch({ allSourcesDone: true, remainingSourcesCount: 3, steps: [{}] }), true);
    assert.equal(isLastCatalogBatch({ allSourcesDone: false, remainingSourcesCount: 0, steps: [{}] }), true);
    assert.equal(isLastCatalogBatch({ allSourcesDone: false, remainingSourcesCount: 3, steps: [] }), true);
  });

  it('image loop end matches the admin panel (error / nothing processed / nothing pending)', () => {
    assert.equal(isLastImageBatch({ ok: true, processed: 10, remainingPending: 40 }), false);
    assert.equal(isLastImageBatch({ ok: false, processed: 10, remainingPending: 40 }), true);
    assert.equal(isLastImageBatch({ ok: true, processed: 0, remainingPending: 40 }), true);
    assert.equal(isLastImageBatch({ ok: true, processed: 10, remainingPending: 0 }), true);
    assert.equal(isLastImageBatch({ ok: true, processed: 10 }), true, 'unknown remaining counts as done (client: ?? 0)');
  });

  it('parses the include list', () => {
    assert.deepEqual([...parseIncludeParam(' diagnostics , preview,,')], ['diagnostics', 'preview']);
    assert.equal(parseIncludeParam(null).size, 0);
  });
});

describe('GET /api/admin/scrapers payload', () => {
  it('returns the report and flags only by default (no diagnostics, no preview items)', async () => {
    const res = await route.GET(mk('/api/admin/scrapers', 'GET'));
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.ok(body.report, 'report present (the dashboard header needs it)');
    assert.equal(typeof body.showScraperSourcesToAdmin, 'boolean');
    assert.equal(typeof body.semanticSearchEnabled, 'boolean');
    assert.equal(typeof body.embeddingConfigured, 'boolean');
    assert.equal('diagnostics' in body, false);
    assert.equal('previewItems' in body, false);
  });

  it('includes diagnostics and preview items only when asked', async () => {
    const res = await route.GET(mk('/api/admin/scrapers?include=diagnostics,preview', 'GET'));
    const body = await res.json();
    assert.ok(body.diagnostics && Array.isArray(body.diagnostics.samples));
    assert.ok(Array.isArray(body.previewItems));
    const only = await (await route.GET(mk('/api/admin/scrapers?include=diagnostics', 'GET'))).json();
    assert.ok(only.diagnostics);
    assert.equal('previewItems' in only, false);
  });

  it('the panel still gets its diagnostics through get_scraper_diagnostics', async () => {
    const res = await route.POST(mk('/api/admin/scrapers', 'POST', { action: 'get_scraper_diagnostics' }));
    const body = await res.json();
    assert.ok(body.diagnostics && Array.isArray(body.diagnostics.samples));
  });
});

describe('POST backfill_images report modes (R2 not configured => nothing to process => last batch)', () => {
  const post = async (extra: Record<string, unknown>) =>
    (await route.POST(mk('/api/admin/scrapers', 'POST', { action: 'backfill_images', limit: 5, ...extra }))).json();

  it('default keeps the report (existing clients)', async () => {
    assert.ok((await post({})).report);
  });
  it('includeReport:false never returns it (workers)', async () => {
    assert.equal('report' in (await post({ includeReport: false })), false);
  });
  it("includeReport:'when_done' returns it on the last batch", async () => {
    assert.ok((await post({ includeReport: 'when_done' })).report);
  });
});

describe('POST get_checkpoints (worker-health card refresh)', () => {
  it('returns only the checkpoint rows: tiny and always fresh', async () => {
    const res = await route.POST(mk('/api/admin/scrapers', 'POST', { action: 'get_checkpoints' }));
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.ok(Array.isArray(body.checkpoints));
    assert.deepEqual(Object.keys(body).sort(), ['checkpoints', 'ok'], 'no report, no diagnostics');
  });
});

describe('compact replies for scripts (includeReport:false)', () => {
  const post = async (body: Record<string, unknown>) =>
    (await route.POST(mk('/api/admin/scrapers', 'POST', body))).json();

  it('backfill_catalog_meta: default keeps the report, includeReport:false drops it', async () => {
    assert.ok((await post({ action: 'backfill_catalog_meta' })).report);
    const compact = await post({ action: 'backfill_catalog_meta', includeReport: false });
    assert.equal('report' in compact, false);
    assert.ok('updatedCachedBrands' in compact, 'the stats the script prints are still there');
  });

  it('get_scraper_diagnostics: compact mode returns only the block list the scripts need', async () => {
    const full = await post({ action: 'get_scraper_diagnostics' });
    assert.ok(full.diagnostics && Array.isArray(full.ignoredNormalizedTitles));
    const compact = await post({ action: 'get_scraper_diagnostics', includeReport: false });
    assert.deepEqual(Object.keys(compact).sort(), ['ignoredNormalizedTitles', 'ok']);
    assert.deepEqual(compact.ignoredNormalizedTitles, full.ignoredNormalizedTitles);
  });

  it('report_scraper_diagnostics: compact mode does not echo the whole diagnostics state back', async () => {
    const payload = { diagnostics: { samples: [], reasonCounts: {}, sourceSiteId: 'shufersal' } };
    const full = await post({ action: 'report_scraper_diagnostics', ...payload });
    assert.ok(full.diagnostics);
    const compact = await post({ action: 'report_scraper_diagnostics', includeReport: false, ...payload });
    assert.deepEqual(compact, { ok: true });
  });
});
