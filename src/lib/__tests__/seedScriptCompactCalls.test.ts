/**
 * scripts/seed-shufersal.mjs talks to /api/admin/scrapers (possibly thousands of calls per run, all Vercel Fast Origin
 * Transfer). Run the real script (--backfill-only --post-sync: no scraping, only the API loops) against a fake API and
 * assert that EVERY call asks for a compact reply (includeReport:false) and that the script still works with it.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type { AddressInfo } from 'node:net';

const SCRIPT = path.resolve(process.cwd(), 'scripts/seed-shufersal.mjs');
let server: http.Server;
let url = '';
const received: Array<Record<string, unknown>> = [];

before(async () => {
  server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      received.push(body);
      const compact = body.includeReport === false;
      res.setHeader('content-type', 'application/json');
      switch (body.action) {
        case 'get_scraper_diagnostics':
          return res.end(JSON.stringify(compact ? { ok: true, ignoredNormalizedTitles: ['חסום'] } : { ok: true, diagnostics: { ignoredTitles: [] } }));
        case 'backfill_catalog_meta':
          return res.end(JSON.stringify({ ok: true, scanned: 10, updatedBarcodes: 2, updatedUnits: 3 }));
        case 'backfill_images':
          return res.end(JSON.stringify({ ok: true, r2Configured: true, synced: 5, recovered: 0, failed: 0, processed: 5, remainingPending: 0 }));
        case 'backfill_embeddings':
          return res.end(JSON.stringify({ ok: true, embedded: 7, processed: 7, remainingEstimate: 0 }));
        default:
          return res.end(JSON.stringify({ ok: true }));
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server.close());

describe('seed-shufersal.mjs API calls are compact', () => {
  it('every call carries includeReport:false and the post-sync loops still complete', async () => {
    const out = await new Promise<{ code: number | null; text: string }>((resolve) => {
      const child = spawn(
        process.execPath,
        [SCRIPT, `--api-url=${url}`, '--secret=test-secret', '--backfill-only', '--post-sync'],
        { env: { PATH: process.env.PATH } as unknown as NodeJS.ProcessEnv, cwd: process.cwd() }
      );
      let text = '';
      child.stdout.on('data', (c) => (text += c));
      child.stderr.on('data', (c) => (text += c));
      child.on('close', (code) => resolve({ code, text }));
    });
    assert.equal(out.code, 0, out.text);
    const actions = received.map((r) => r.action);
    for (const a of ['get_scraper_diagnostics', 'backfill_catalog_meta', 'backfill_images', 'backfill_embeddings']) {
      assert.ok(actions.includes(a), `script called ${a}`);
    }
    assert.ok(received.length >= 4);
    for (const call of received) {
      assert.equal(call.includeReport, false, `${String(call.action)} must request a compact reply`);
    }
    assert.match(out.text, /נטענו 1 כותרות חסומות/, 'block list still read from the compact reply');
    assert.match(out.text, /הושלמו 2 ברקודים/, 'meta backfill summary still printed');
  });
});
