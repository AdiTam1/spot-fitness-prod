import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { ScraperCheckpointSummary } from '@/types/nutrition';
import {
  classifyStepFailureReason,
  evaluateWorkerHealth,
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
