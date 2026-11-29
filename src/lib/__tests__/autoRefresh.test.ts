import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  AUTO_REFRESH_INTERVAL_MS,
  AUTO_REFRESH_MAX_MS,
  autoRefreshMinutesLeft,
  decideAutoRefresh,
} from '../scrapers/autoRefresh';

describe('worker-health auto refresh policy (Vercel FOT guard)', () => {
  const t0 = 1_000_000;

  it('is conservative by construction: 30s interval, hard stop after 20 minutes', () => {
    assert.equal(AUTO_REFRESH_INTERVAL_MS, 30_000);
    assert.equal(AUTO_REFRESH_MAX_MS, 20 * 60_000);
    // worst case number of polls from a single enable
    assert.equal(AUTO_REFRESH_MAX_MS / AUTO_REFRESH_INTERVAL_MS, 40);
  });

  it('refreshes while the tab is visible', () => {
    assert.equal(decideAutoRefresh({ enabledAtMs: t0, nowMs: t0 + 30_000, tabVisible: true }), 'refresh');
  });

  it('skips (costs nothing) while the tab is hidden, but keeps counting toward the stop time', () => {
    assert.equal(decideAutoRefresh({ enabledAtMs: t0, nowMs: t0 + 60_000, tabVisible: false }), 'skip');
    assert.equal(decideAutoRefresh({ enabledAtMs: t0, nowMs: t0 + AUTO_REFRESH_MAX_MS, tabVisible: false }), 'expired');
  });

  it('expires after 20 minutes even if the tab is visible', () => {
    assert.equal(decideAutoRefresh({ enabledAtMs: t0, nowMs: t0 + AUTO_REFRESH_MAX_MS - 1, tabVisible: true }), 'refresh');
    assert.equal(decideAutoRefresh({ enabledAtMs: t0, nowMs: t0 + AUTO_REFRESH_MAX_MS, tabVisible: true }), 'expired');
  });

  it('minutes left counts down and never goes negative', () => {
    assert.equal(autoRefreshMinutesLeft(t0, t0), 20);
    assert.equal(autoRefreshMinutesLeft(t0, t0 + 5 * 60_000), 15);
    assert.equal(autoRefreshMinutesLeft(t0, t0 + 99 * 60_000), 0);
  });
});
