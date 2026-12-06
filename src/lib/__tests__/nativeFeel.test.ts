import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { haptic } from '../haptics';

describe('haptics', () => {
  it('is a safe no-op without a window (SSR / node)', () => {
    assert.doesNotThrow(() => {
      haptic();
      haptic('success');
      haptic('error');
    });
  });
});

import { parseViewState, VIEW_STATE_TTL_MS } from '../viewState';

describe('viewState', () => {
  const today = '2026-12-06';
  const now = 1_000_000_000_000;
  const raw = (o: Record<string, unknown>) => JSON.stringify({ section: 'metrics', journalSubTab: 'activity', date: '2026-12-04', savedAt: now - 1000, ...o });

  it('restores a fresh, valid state', () => {
    assert.deepEqual(parseViewState(raw({}), today, now), { section: 'metrics', journalSubTab: 'activity', date: '2026-12-04' });
  });
  it('expires after the TTL and rejects clock-skewed or malformed data', () => {
    assert.equal(parseViewState(raw({ savedAt: now - VIEW_STATE_TTL_MS - 1 }), today, now), null);
    assert.equal(parseViewState(raw({ savedAt: now + 5000 }), today, now), null);
    assert.equal(parseViewState('{oops', today, now), null);
    assert.equal(parseViewState(raw({ section: 'admin' }), today, now), null);
    assert.equal(parseViewState(null, today, now), null);
  });
  it('never restores a future day or one outside the 14-day log window', () => {
    assert.equal(parseViewState(raw({ date: '2026-12-09' }), today, now)!.date, today);
    assert.equal(parseViewState(raw({ date: '2026-11-01' }), today, now)!.date, today);
    assert.equal(parseViewState(raw({ date: 'garbage' }), today, now)!.date, today);
    assert.equal(parseViewState(raw({ date: '2026-11-23' }), today, now)!.date, '2026-11-23');
  });
});
