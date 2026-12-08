/**
 * H22: windowed read helpers. The SQL function itself (supabase/migrations/20261208_trainee_logs_window.sql)
 * was verified against a real Postgres; here we test the in-process pieces.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { TraineeProfile } from '@/types/nutrition';

describe('filterLogsToRange', () => {
  it('keeps non-date keys and date keys inside the inclusive range only', async () => {
    const { filterLogsToRange } = await import('../serverStore');
    const logs = {
      __profile_meta: { agentTokens: [1] },
      weird_key: 7,
      '2026-12-03': { a: 1 },
      '2026-12-04': { a: 2 },
      '2026-12-10': { a: 3 },
      '2026-12-11': { a: 4 },
    } as unknown as TraineeProfile['logs'];
    const out = filterLogsToRange(logs, '2026-12-04', '2026-12-10');
    assert.deepEqual(Object.keys(out).sort(), ['2026-12-04', '2026-12-10', '__profile_meta', 'weird_key']);
  });

  it('NO_DAYS keeps meta only and tolerates empty or missing logs', async () => {
    const { filterLogsToRange } = await import('../serverStore');
    const { NO_DAYS, dayWindow, rangeWindow } = await import('../mcpDiary');
    const logs = { __profile_meta: {}, '2026-12-04': {} } as unknown as TraineeProfile['logs'];
    assert.deepEqual(Object.keys(filterLogsToRange(logs, NO_DAYS.from, NO_DAYS.to)), ['__profile_meta']);
    assert.deepEqual(filterLogsToRange(undefined as unknown as TraineeProfile['logs'], 'a', 'b'), {});
    assert.deepEqual(dayWindow('2026-12-04', new Date()), { from: '2026-12-04', to: '2026-12-04' });
    assert.deepEqual(dayWindow('nope', new Date()), NO_DAYS);
    assert.deepEqual(rangeWindow('2026-12-05', '2026-12-04'), NO_DAYS);
    assert.deepEqual(rangeWindow(undefined, '2026-12-04'), NO_DAYS);
  });
});
