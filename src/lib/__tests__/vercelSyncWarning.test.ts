import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildVercelRunWarning } from '../scrapers/vercelSyncWarning';

const healthy = { neverRan: false, workerStale: false, hoursSinceWorkerRun: 5 };

describe('buildVercelRunWarning (confirm before heavy syncs run on Vercel)', () => {
  it('warns while the nightly worker is healthy, and says when it last ran', () => {
    const msg = buildVercelRunWarning(healthy, 'catalog')!;
    assert.ok(msg);
    assert.match(msg, /ה-Worker הלילי/);
    assert.match(msg, /לפני 5 שעות/);
    assert.match(msg, /Vercel/);
    assert.match(msg, /להמשיך בכל זאת\?$/);
  });

  it('describes what the worker does for each kind of run', () => {
    assert.match(buildVercelRunWarning(healthy, 'catalog')!, /מסנכרן את כל מקורות הקטלוג/);
    assert.match(buildVercelRunWarning(healthy, 'source')!, /כולל המקור הזה/);
    assert.match(buildVercelRunWarning(healthy, 'images')!, /תור התמונות/);
    assert.match(buildVercelRunWarning(healthy, 'embeddings')!, /Embeddings/);
  });

  it('never nags when the worker has never run or is stale (the buttons are then legitimately needed)', () => {
    for (const kind of ['catalog', 'source', 'images', 'embeddings'] as const) {
      assert.equal(buildVercelRunWarning({ neverRan: true, workerStale: true, hoursSinceWorkerRun: null }, kind), null);
      assert.equal(buildVercelRunWarning({ neverRan: false, workerStale: true, hoursSinceWorkerRun: 50 }, kind), null);
    }
  });

  it('Open Food Facts API sync always gets a warning: it is blocked for servers, the monthly dump replaces it', () => {
    const stale = { neverRan: true, workerStale: true, hoursSinceWorkerRun: null };
    const msg = buildVercelRunWarning(stale, 'openfoodfacts')!;
    assert.ok(msg);
    assert.match(msg, /דומפ חודשי/);
    assert.ok(buildVercelRunWarning(healthy, 'openfoodfacts'));
  });

  it('formats the age sensibly', () => {
    assert.match(buildVercelRunWarning({ ...healthy, hoursSinceWorkerRun: 0.2 }, 'images')!, /לפני פחות משעה/);
    assert.match(buildVercelRunWarning({ ...healthy, hoursSinceWorkerRun: 30 }, 'images')!, /לפני 30 שעות/);
    assert.match(buildVercelRunWarning({ ...healthy, hoursSinceWorkerRun: 40 }, 'images')!, /לפני 40 שעות/);
  });
});
