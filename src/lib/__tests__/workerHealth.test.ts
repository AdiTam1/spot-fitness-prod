import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { ScraperCheckpointSummary } from '@/types/nutrition';
import {
  classifyStepFailureReason,
  evaluateOffDumpHealth,
  evaluateWorkerHealth,
  OFF_DUMP_STALE_AFTER_MS,
  WORKER_STALE_AFTER_MS,
} from '../scrapers/workerHealth';

const NOW = Date.UTC(2026, 10, 30, 12, 0, 0);
const ago = (h: number) => new Date(NOW - h * 3600_000).toISOString();
const cp = (over: Partial<ScraperCheckpointSummary>): ScraperCheckpointSummary => ({
  sourceId: 'victory',
  status: 'completed',
  lastRunAt: ago(2),
  runnerHost: 'hetzner-worker',
  lastError: null,
  ...over,
});
const IDS = ['openfoodfacts', 'victory', 'shufersal'];

describe('evaluateWorkerHealth', () => {
  it('ok when the nightly worker ran recently and nothing failed', () => {
    const h = evaluateWorkerHealth(
      [cp({ sourceId: 'openfoodfacts' }), cp({ sourceId: 'victory' }), cp({ sourceId: 'shufersal' })],
      IDS,
      NOW
    );
    assert.equal(h.level, 'ok');
    assert.equal(h.workerStale, false);
    assert.equal(h.errorSources.length, 0);
  });

  it('Shufersal foreign-IP block is informational: does not make the card warn/error', () => {
    const h = evaluateWorkerHealth(
      [
        cp({ sourceId: 'openfoodfacts' }),
        cp({ sourceId: 'victory' }),
        cp({ sourceId: 'shufersal', status: 'error', lastError: 'שופרסל חסום לשרת חו״ל כרגע (WAF)' }),
      ],
      IDS,
      NOW
    );
    assert.equal(h.level, 'ok');
    assert.deepEqual(h.expectedBlockedSources.map((s) => s.sourceId), ['shufersal']);
    assert.equal(h.errorSources.length, 0);
  });

  it('a real source error (e.g. OFF HTTP 503) is reported as error with its message', () => {
    const h = evaluateWorkerHealth(
      [cp({ sourceId: 'openfoodfacts', status: 'error', lastError: 'Open Food Facts HTTP 503' }), cp({ sourceId: 'victory' })],
      IDS,
      NOW
    );
    assert.equal(h.level, 'error');
    assert.equal(h.errorSources[0].sourceId, 'openfoodfacts');
    assert.match(h.errorSources[0].message || '', /503/);
  });

  it('a non-Shufersal "חסום" error is NOT treated as expected', () => {
    const h = evaluateWorkerHealth(
      [cp({ sourceId: 'victory', status: 'error', lastError: 'האתר חסום' })],
      IDS,
      NOW
    );
    assert.equal(h.level, 'error');
  });

  it('warns when the nightly worker has not run for more than 36h', () => {
    const h = evaluateWorkerHealth(
      [cp({ sourceId: 'victory', lastRunAt: ago(40) }), cp({ sourceId: 'openfoodfacts', lastRunAt: ago(40) })],
      IDS,
      NOW
    );
    assert.equal(h.workerStale, true);
    assert.equal(h.level, 'warn');
    assert.ok((h.hoursSinceWorkerRun || 0) > WORKER_STALE_AFTER_MS / 3600_000);
  });

  it('warns (never ran) when only Vercel hosts wrote checkpoints', () => {
    const h = evaluateWorkerHealth([cp({ runnerHost: 'vercel-cron' })], IDS, NOW);
    assert.equal(h.neverRan, true);
    assert.equal(h.level, 'warn');
  });
});

describe('classifyStepFailureReason', () => {
  it('maps failures to the right diagnostics reason', () => {
    assert.equal(classifyStepFailureReason({ blocked: true }), 'waf_blocked');
    assert.equal(classifyStepFailureReason({ error: 'Open Food Facts HTTP 503' }), 'http_error');
    assert.equal(classifyStepFailureReason({ error: 'fetch failed' }), 'http_error');
    assert.equal(classifyStepFailureReason({ error: 'unexpected token <' }), 'parse_error');
    assert.equal(classifyStepFailureReason({ runError: 'כשל בשמירה' }), 'http_error');
  });
});

describe('evaluateOffDumpHealth (monthly bulk-dump import monitoring)', () => {
  const dump = (over: Partial<ScraperCheckpointSummary>) =>
    cp({
      sourceId: 'openfoodfacts_dump',
      status: 'completed',
      lastRunAt: ago(24),
      lastInsertedCount: 3713,
      lastSkippedCount: 5507,
      totalItemsInSource: 9410,
      ...over,
    });

  it('never: no row yet (informational, does not affect the card level)', () => {
    assert.equal(evaluateOffDumpHealth([], NOW).state, 'never');
    const h = evaluateWorkerHealth([cp({ sourceId: 'victory' }), cp({ sourceId: 'openfoodfacts' })], IDS, NOW);
    assert.equal(h.offDump.state, 'never');
    assert.equal(h.level, 'ok');
  });

  it('ok: completed recently, with the run counts', () => {
    const d = evaluateOffDumpHealth([dump({})], NOW);
    assert.equal(d.state, 'ok');
    assert.equal(d.savedCount, 3713);
    assert.equal(d.rejectedCount, 5507);
    assert.equal(d.israeliProducts, 9410);
  });

  it('running: in_progress with a fresh heartbeat; stalled when the heartbeat is old', () => {
    assert.equal(evaluateOffDumpHealth([dump({ status: 'in_progress', lastRunAt: ago(0.1) })], NOW).state, 'running');
    const stalled = evaluateOffDumpHealth([dump({ status: 'in_progress', lastRunAt: ago(2) })], NOW);
    assert.equal(stalled.state, 'stalled');
    assert.match(stalled.message || '', /30 דקות/);
  });

  it('error: surfaces the failure and turns the card red', () => {
    const rows = [
      cp({ sourceId: 'victory' }),
      cp({ sourceId: 'openfoodfacts' }),
      dump({ status: 'error', lastError: 'OFF dump: timed out after 150 minutes' }),
    ];
    const d = evaluateOffDumpHealth(rows, NOW);
    assert.equal(d.state, 'error');
    assert.match(d.message || '', /timed out/);
    assert.equal(evaluateWorkerHealth(rows, IDS, NOW).level, 'error');
  });

  it('stale: no successful import for more than 45 days warns', () => {
    const old = new Date(NOW - OFF_DUMP_STALE_AFTER_MS - 3600_000).toISOString();
    const rows = [cp({ sourceId: 'victory' }), cp({ sourceId: 'openfoodfacts' }), dump({ lastRunAt: old })];
    assert.equal(evaluateOffDumpHealth(rows, NOW).state, 'stale');
    assert.equal(evaluateWorkerHealth(rows, IDS, NOW).level, 'warn');
  });

  it('the monitoring row never counts as the nightly worker run', () => {
    const h = evaluateWorkerHealth([dump({ lastRunAt: ago(1) })], IDS, NOW);
    assert.equal(h.neverRan, true, 'only the dump wrote a checkpoint recently');
  });
});
